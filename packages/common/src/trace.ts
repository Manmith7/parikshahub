import type { Redis } from 'ioredis';
import type pg from 'pg';

/**
 * Trace records. Events produced and consumed are already in each service's outbox
 * and inbox (indexed by trace_id). Work that leaves no row of its own (a job run by a
 * worker, an event applied to a Redis read model) is appended to a capped Redis list
 * per trace. The gateway merges both into one timeline: GET /api/admin/trace/:traceId.
 */
export interface TraceEntry {
  at: string;
  service: string;
  kind: 'event.produced' | 'event.consumed' | 'job.done' | 'job.failed' | 'task';
  type: string;
  id: string;
  detail?: Record<string, unknown>;
}

const TRACE_TTL_SECONDS = 7 * 24 * 3600;
const TRACE_MAX_ENTRIES = 2_000;

export async function recordTrace(redis: Redis, traceId: string, entry: Omit<TraceEntry, 'at'>): Promise<void> {
  const key = `trace:${traceId}`;
  await redis
    .multi()
    .rpush(key, JSON.stringify({ at: new Date().toISOString(), ...entry }))
    .ltrim(key, -TRACE_MAX_ENTRIES, -1)
    .expire(key, TRACE_TTL_SECONDS)
    .exec();
}

export async function readRedisTrace(redis: Redis, traceId: string): Promise<TraceEntry[]> {
  const raw = await redis.lrange(`trace:${traceId}`, 0, -1);
  return raw.map((r) => JSON.parse(r) as TraceEntry);
}

/** The DB side of a service's trace: outbox (produced), inbox (consumed), timers. */
export async function readDatabaseTrace(pool: pg.Pool, service: string, traceId: string): Promise<TraceEntry[]> {
  const [produced, consumed, tasks] = await Promise.all([
    pool.query<{ event_id: string; type: string; version: number; kind: string; created_at: Date; published_at: Date | null }>(
      `select event_id, type, version, kind, created_at, published_at from outbox
        where trace_id = $1 order by id limit 500`,
      [traceId],
    ),
    pool.query<{ event_id: string; type: string; version: number; consumer: string; received_at: Date }>(
      `select event_id, type, version, consumer, received_at from inbox
        where trace_id = $1 order by received_at limit 500`,
      [traceId],
    ),
    pool.query<{ id: string; kind: string; status: string; due_at: Date; created_at: Date }>(
      `select id, kind, status, due_at, created_at from scheduled_tasks
        where trace_id = $1 order by id limit 200`,
      [traceId],
    ),
  ]);
  return [
    ...produced.rows.map<TraceEntry>((r) => ({
      at: r.created_at.toISOString(),
      service,
      kind: 'event.produced',
      type: r.kind === 'job' ? `job:${r.type}` : `${r.type}.v${r.version}`,
      id: r.event_id,
      detail: { publishedAt: r.published_at?.toISOString() ?? null },
    })),
    ...consumed.rows.map<TraceEntry>((r) => ({
      at: r.received_at.toISOString(),
      service,
      kind: 'event.consumed',
      type: `${r.type}.v${r.version}`,
      id: r.event_id,
    })),
    ...tasks.rows.map<TraceEntry>((r) => ({
      at: r.created_at.toISOString(),
      service,
      kind: 'task',
      type: r.kind,
      id: String(r.id),
      detail: { status: r.status, dueAt: r.due_at.toISOString() },
    })),
  ];
}
