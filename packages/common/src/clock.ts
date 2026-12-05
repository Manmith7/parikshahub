import type { Redis } from 'ioredis';
import { currentContext } from './context.ts';
import { logger } from './logger.ts';

/**
 * Controllable time. Every deadline, publication minute and timeout in the platform
 * reads `clock.now(examId)`, which is wall-clock time plus an offset stored in Redis.
 * Offsets are per exam, so a scenario can fast-forward its own exam without moving
 * the demo exam. The key "*" sets a default offset for exams without their own.
 *
 * All replicas learn about a change through pub/sub within milliseconds, and also
 * poll once a second in case a message is missed.
 */
const OFFSETS_KEY = 'clock:offset';
const CHANGED_CHANNEL = 'clock:changed';
const DEFAULT_KEY = '*';

let offsets = new Map<string, number>();
let redisForClock: Redis | undefined;

function offsetFor(examId: string | null | undefined): number {
  if (examId) {
    const own = offsets.get(examId);
    if (own !== undefined) return own;
  }
  return offsets.get(DEFAULT_KEY) ?? 0;
}

export const clock = {
  /** Current time for an exam (defaults to the exam in the current trace context). */
  now(examId?: string | null): Date {
    return new Date(clock.nowMs(examId));
  },
  nowMs(examId?: string | null): number {
    return Date.now() + offsetFor(examId ?? currentContext()?.examId);
  },
  offsetMs(examId?: string | null): number {
    return offsetFor(examId);
  },
  /** Largest offset in force: used to pre-filter timers before checking each exam's own time. */
  maxOffsetMs(): number {
    let max = 0;
    for (const v of offsets.values()) max = Math.max(max, v);
    return max;
  },
};

async function refresh(): Promise<void> {
  if (!redisForClock) return;
  const all = await redisForClock.hgetall(OFFSETS_KEY);
  const next = new Map<string, number>();
  for (const [k, v] of Object.entries(all)) {
    const n = Number(v);
    if (Number.isFinite(n)) next.set(k, n);
  }
  offsets = next;
}

export async function startClock(redis: Redis, subscriber: Redis): Promise<() => void> {
  redisForClock = redis;
  await refresh();
  await subscriber.subscribe(CHANGED_CHANNEL);
  subscriber.on('message', (channel) => {
    if (channel === CHANGED_CHANNEL) refresh().catch((err) => logger.warn({ err }, 'clock refresh failed'));
  });
  const timer = setInterval(() => {
    refresh().catch((err) => logger.warn({ err: (err as Error).message }, 'clock refresh failed'));
  }, 1_000);
  timer.unref();
  return () => clearInterval(timer);
}

/** Set an exam's clock so that `now(examId)` returns `target` from this moment on. */
export async function setClock(redis: Redis, examId: string, target: Date): Promise<number> {
  const offset = target.getTime() - Date.now();
  await redis.hset(OFFSETS_KEY, examId, String(offset));
  await redis.publish(CHANGED_CHANNEL, examId);
  offsets.set(examId, offset);
  return offset;
}

/** Move an exam's clock forward (or back) by `deltaMs`. */
export async function advanceClock(redis: Redis, examId: string, deltaMs: number): Promise<number> {
  const current = Number((await redis.hget(OFFSETS_KEY, examId)) ?? offsetFor(examId));
  const offset = current + deltaMs;
  await redis.hset(OFFSETS_KEY, examId, String(offset));
  await redis.publish(CHANGED_CHANNEL, examId);
  offsets.set(examId, offset);
  return offset;
}

export async function resetClock(redis: Redis, examId: string): Promise<void> {
  await redis.hdel(OFFSETS_KEY, examId);
  await redis.publish(CHANGED_CHANNEL, examId);
  offsets.delete(examId);
}

export const CLOCK_DEFAULT_KEY = DEFAULT_KEY;
