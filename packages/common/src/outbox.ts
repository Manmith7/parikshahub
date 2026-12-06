import { sql } from 'drizzle-orm';
import type pg from 'pg';
import {
  EXCHANGES,
  type Envelope,
  type EventType,
  type PayloadOf,
  type QueueName,
  convertPayload,
  eventDefinition,
  parsePayload,
  routingKey,
} from '@ph/contracts';
import type { Broker } from './broker.ts';
import { clock } from './clock.ts';
import { currentContext, newTraceId } from './context.ts';
import type { DbOrTx } from './db.ts';
import { uuidv7 } from './ids.ts';
import { logger } from './logger.ts';
import { outbox } from './schema.ts';

const NOTIFY_CHANNEL = 'outbox';
const INSERT_CHUNK = 1_000;

export interface EmitInput<E extends EventType> {
  type: E;
  payload: PayloadOf<E>;
  examId?: string | null;
  aggregateId?: string | null;
  aggregateVersion?: number | null;
}

type OutboxInsert = typeof outbox.$inferInsert;

function producer(): string {
  return process.env.SERVICE_NAME ?? 'unknown';
}

/**
 * Record an event in the outbox, inside the caller's transaction.
 * The payload is validated against the latest version's schema; if the producer is
 * dual-publishing during a migration, a down-cast copy is written for each older version.
 * Returns the eventId.
 */
export async function emitEvent<E extends EventType>(tx: DbOrTx, input: EmitInput<E>): Promise<string> {
  const [eventId] = await emitEvents(tx, [input]);
  return eventId!;
}

/** Bulk form of emitEvent: one multi-row insert per 1,000 events (allocation commits announce lakhs). */
export async function emitEvents<E extends EventType>(tx: DbOrTx, inputs: EmitInput<E>[]): Promise<string[]> {
  const rows: OutboxInsert[] = [];
  const ids: string[] = [];
  for (const input of inputs) {
    const built = buildEventRows(input);
    ids.push(built.eventId);
    rows.push(...built.rows);
  }
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await tx.insert(outbox).values(rows.slice(i, i + INSERT_CHUNK));
  }
  if (rows.length) await tx.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, '')`);
  return ids;
}

let pins: Map<string, number> | undefined;
function producerPins(): Map<string, number> {
  if (!pins) {
    pins = new Map();
    for (const part of (process.env.CONTRACT_PINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const [type, version] = part.split('@');
      if (type && Number.isInteger(Number(version))) pins.set(type, Number(version));
    }
  }
  return pins;
}

function buildEventRows<E extends EventType>(input: EmitInput<E>): { eventId: string; rows: OutboxInsert[] } {
  const def = eventDefinition(input.type);
  const payload = parsePayload(input.type, def.latest, input.payload);
  const ctx = currentContext();
  const examId = input.examId ?? ctx?.examId ?? null;
  const eventId = uuidv7();
  const traceId = ctx?.traceId ?? newTraceId();
  const occurredAt = clock.now(examId).toISOString();

  // A process pinned to an older version (CONTRACT_PINS) behaves like an older build: it
  // publishes only the versions that build knew, so newer consumers must upcast its events.
  const pin = producerPins().get(input.type);
  const versions = pin === undefined ? def.publish : def.publish.filter((v) => v <= pin);
  const rows: OutboxInsert[] = versions.map((version) => {
    const versionPayload =
      version === def.latest
        ? payload
        : parsePayload(input.type, version, convertPayload(input.type, payload, def.latest, version));
    const envelope: Envelope = {
      eventId,
      type: input.type,
      version,
      examId,
      aggregateId: input.aggregateId ?? null,
      aggregateVersion: input.aggregateVersion ?? null,
      occurredAt,
      producer: producer(),
      traceId,
      causationId: ctx?.causationId ?? null,
      payload: versionPayload,
    };
    return {
      messageId: uuidv7(),
      eventId,
      kind: 'event',
      exchange: EXCHANGES.events,
      routingKey: routingKey(input.type, version),
      type: input.type,
      version,
      examId,
      aggregateId: input.aggregateId ?? null,
      envelope,
      traceId,
    };
  });
  return { eventId, rows };
}

export interface JobInput {
  queue: QueueName;
  payload: Record<string, unknown>;
  examId?: string | null;
  aggregateId?: string | null;
  /** Defaults to a new UUIDv7. Pass a stable id to make re-enqueueing recognisable. */
  jobId?: string;
}

/**
 * Enqueue work-queue jobs through the outbox, inside the caller's transaction:
 * the job exists if and only if the state change that needs it was committed.
 */
export async function enqueueJobs(tx: DbOrTx, jobs: JobInput[]): Promise<string[]> {
  if (jobs.length === 0) return [];
  const ctx = currentContext();
  const traceId = ctx?.traceId ?? newTraceId();
  const ids: string[] = [];
  const rows: OutboxInsert[] = jobs.map((job) => {
    const jobId = job.jobId ?? uuidv7();
    ids.push(jobId);
    const examId = job.examId ?? ctx?.examId ?? null;
    const envelope: Envelope = {
      eventId: jobId,
      type: job.queue,
      version: 1,
      examId,
      aggregateId: job.aggregateId ?? null,
      aggregateVersion: null,
      occurredAt: clock.now(examId).toISOString(),
      producer: producer(),
      traceId,
      causationId: ctx?.causationId ?? null,
      payload: job.payload,
    };
    return {
      messageId: uuidv7(),
      eventId: jobId,
      kind: 'job',
      exchange: EXCHANGES.work,
      routingKey: job.queue,
      type: job.queue,
      version: 1,
      examId,
      aggregateId: job.aggregateId ?? null,
      envelope,
      traceId,
    };
  });
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await tx.insert(outbox).values(rows.slice(i, i + INSERT_CHUNK));
  }
  await tx.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, '')`);
  return ids;
}

export interface RelayOptions {
  pool: pg.Pool;
  broker: Broker;
  batchSize?: number;
  pollMs?: number;
  /**
   * Test hook, called after the broker confirmed a batch and before the rows are
   * marked published. Throwing (or exiting) here reproduces "crashed between the two".
   */
  afterPublish?: (count: number) => void | Promise<void>;
}

export interface Relay {
  /** Relay everything currently pending; resolves when the outbox is empty. */
  flush(): Promise<void>;
  stop(): Promise<void>;
}

interface OutboxRow {
  id: string;
  message_id: string;
  exchange: string;
  routing_key: string;
  type: string;
  version: number;
  envelope: unknown;
  trace_id: string;
}

/**
 * Moves committed outbox rows to the broker. At-least-once: a crash after the broker
 * confirmed but before the rows were marked means they are published again, and the
 * consumers' inboxes drop the duplicates. Several replicas can relay at once
 * (FOR UPDATE SKIP LOCKED). Wakes on NOTIFY, and polls as a fallback.
 */
export async function startOutboxRelay(opts: RelayOptions): Promise<Relay> {
  const batchSize = opts.batchSize ?? 500;
  let stopped = false;
  let running: Promise<void> | undefined;
  let again = false;

  async function relayBatch(): Promise<number> {
    const client = await opts.pool.connect();
    try {
      await client.query('begin');
      const { rows } = await client.query<OutboxRow>(
        `select id, message_id, exchange, routing_key, type, version, envelope, trace_id
           from outbox
          where published_at is null
          order by id
          limit $1
          for update skip locked`,
        [batchSize],
      );
      if (rows.length === 0) {
        await client.query('commit');
        return 0;
      }
      await opts.broker.publishMany(
        rows.map((r) => ({
          exchange: r.exchange,
          routingKey: r.routing_key,
          content: Buffer.from(JSON.stringify(r.envelope)),
          options: {
            messageId: r.message_id,
            type: r.type,
            headers: { 'x-trace-id': r.trace_id, 'x-version': r.version },
          },
        })),
      );
      if (opts.afterPublish) await opts.afterPublish(rows.length);
      await client.query('update outbox set published_at = now() where id = any($1::bigint[])', [
        rows.map((r) => r.id),
      ]);
      await client.query('commit');
      return rows.length;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function drain(): Promise<void> {
    do {
      again = false;
      while (!stopped && (await relayBatch()) === batchSize) {
        /* keep going while full batches come back */
      }
    } while (again && !stopped);
  }

  function kick(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = drain()
      .catch((err) => logger.error({ err: (err as Error).message }, 'outbox relay failed; will retry'))
      .finally(() => {
        running = undefined;
      });
    return running;
  }

  let listenClient: pg.PoolClient | undefined;
  const listen = async () => {
    try {
      listenClient = await opts.pool.connect();
      listenClient.on('notification', () => void kick());
      listenClient.on('error', (err) => {
        logger.warn({ err: err.message }, 'outbox listener lost; relying on polling until it reconnects');
        listenClient?.release(err);
        listenClient = undefined;
        if (!stopped) setTimeout(() => void listen(), 2_000);
      });
      await listenClient.query(`listen ${NOTIFY_CHANNEL}`);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'outbox listener failed to start');
      if (!stopped) setTimeout(() => void listen(), 2_000);
    }
  };
  await listen();

  const timer = setInterval(() => void kick(), opts.pollMs ?? 500);
  timer.unref();
  void kick();

  return {
    async flush() {
      await kick();
      if (running) await running;
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (running) await running;
      if (listenClient) {
        await listenClient.query(`unlisten ${NOTIFY_CHANNEL}`).catch(() => undefined);
        listenClient.release();
      }
    },
  };
}
