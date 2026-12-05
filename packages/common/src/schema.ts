import { sql } from 'drizzle-orm';
import {
  bigserial,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Platform tables present in every service database. Each service re-exports
 * them from its own schema.ts so its drizzle migrations create them.
 */

/**
 * Transactional outbox: written in the same transaction as the state change it
 * announces, relayed to the broker afterwards. State and announced events can
 * therefore never disagree, even if the process dies between the two.
 * Rows are kept: the outbox is also the service's event history (replay, trace).
 */
export const outbox = pgTable(
  'outbox',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** Unique per broker message (one per published version). */
    messageId: uuid('message_id').notNull().unique(),
    /** Shared by every version-copy of one logical event. */
    eventId: uuid('event_id').notNull(),
    kind: text('kind', { enum: ['event', 'job'] }).notNull(),
    exchange: text('exchange').notNull(),
    routingKey: text('routing_key').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
    examId: text('exam_id'),
    aggregateId: text('aggregate_id'),
    envelope: jsonb('envelope').notNull(),
    traceId: text('trace_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [
    index('outbox_unpublished_idx').on(t.id).where(sql`${t.publishedAt} is null`),
    index('outbox_trace_idx').on(t.traceId),
    index('outbox_type_idx').on(t.type, t.id),
  ],
);

/**
 * Inbox: one row per event a consumer has applied, inserted in the same
 * transaction as the consumer's own state change. A redelivered or duplicated
 * event conflicts on the primary key and is skipped. The payload is kept as the
 * consumer's own history, so its projections can be rebuilt without asking anyone.
 */
export const inbox = pgTable(
  'inbox',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    type: text('type').notNull(),
    version: integer('version').notNull(),
    examId: text('exam_id'),
    traceId: text('trace_id').notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.consumer, t.eventId] }),
    index('inbox_trace_idx').on(t.traceId),
    index('inbox_type_idx').on(t.type, t.receivedAt),
  ],
);

/**
 * Durable timers on the controllable exam clock: publication minutes, receipt
 * timeouts, payment reconciliation, long webhook back-off. Broker TTLs follow
 * wall-clock time, so anything a test must be able to fast-forward lives here.
 */
export const scheduledTasks = pgTable(
  'scheduled_tasks',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    kind: text('kind').notNull(),
    /** Optional idempotency key: scheduling the same key twice keeps the first. */
    dedupeKey: text('dedupe_key'),
    examId: text('exam_id'),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status', { enum: ['pending', 'done', 'failed'] }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('scheduled_tasks_dedupe_idx').on(t.dedupeKey),
    index('scheduled_tasks_due_idx').on(t.dueAt).where(sql`${t.status} = 'pending'`),
  ],
);
