import type { Envelope } from '@ph/contracts';
import type { Redis } from 'ioredis';
import type { DbOrTx } from './db.ts';
import { inbox } from './schema.ts';
import { recordTrace } from './trace.ts';

/**
 * Claim an event for a consumer inside the consumer's transaction.
 * Returns false if this consumer already applied the event (a duplicate, a redelivery,
 * or another version-copy of a dual-published event): the caller must then do nothing.
 */
export async function claimInbox(tx: DbOrTx, consumer: string, envelope: Envelope): Promise<boolean> {
  const inserted = await tx
    .insert(inbox)
    .values({
      consumer,
      eventId: envelope.eventId,
      type: envelope.type,
      version: envelope.version,
      examId: envelope.examId ?? null,
      traceId: envelope.traceId,
      payload: (envelope.payload ?? {}) as object,
    })
    .onConflictDoNothing()
    .returning({ eventId: inbox.eventId });
  return inserted.length > 0;
}

/**
 * Inbox for consumers without a database (the lookup read models).
 * Their writes are idempotent by construction (versioned, last-writer-wins), so this
 * is an optimisation that skips repeat work, not the correctness guarantee.
 */
/** Whether a read-model consumer already applied this event. */
export async function seenRedisInbox(redis: Redis, consumer: string, envelope: Envelope): Promise<boolean> {
  return (await redis.exists(`inbox:${consumer}:${envelope.eventId}`)) === 1;
}

/**
 * Record that a read-model consumer applied an event. Called only AFTER the handler succeeded:
 * a handler that fails (or a process that dies mid-way) leaves no mark, so the retry redoes
 * the work. Read-model writes are versioned, so a rare concurrent double-apply is harmless.
 */
export async function claimRedisInbox(redis: Redis, consumer: string, envelope: Envelope): Promise<boolean> {
  const ok = await redis.set(`inbox:${consumer}:${envelope.eventId}`, envelope.traceId, 'EX', 7 * 24 * 3600, 'NX');
  if (ok === 'OK') {
    await recordTrace(redis, envelope.traceId, {
      service: consumer,
      kind: 'event.consumed',
      type: `${envelope.type}.v${envelope.version}`,
      id: envelope.eventId,
    });
  }
  return ok === 'OK';
}
