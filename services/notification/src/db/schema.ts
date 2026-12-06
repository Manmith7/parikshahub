import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/**
 * Operational alerts from every service (dead-lettered messages, failed gates, vendor outages).
 * Kept so "someone is told" has a durable answer: the admin console lists them.
 */
export const opsAlerts = pgTable(
  'ops_alerts',
  {
    eventId: uuid('event_id').primaryKey(),
    severity: text('severity').notNull(),
    source: text('source').notNull(),
    code: text('code').notNull(),
    message: text('message').notNull(),
    details: jsonb('details'),
    traceId: text('trace_id').notNull(),
    raisedAt: timestamp('raised_at', { withTimezone: true }).notNull(),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    acknowledgedBy: text('acknowledged_by'),
  },
  (t) => [index('ops_alerts_raised_idx').on(t.raisedAt)],
);

/**
 * One row per thing a candidate must be told. dedupe_key makes each notification exist
 * once however often its cause is redelivered (e.g. `card:<cardId>:v<version>`).
 * Per-channel deliveries hang off this row (result day, P7).
 */
export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    kind: text('kind', { enum: ['ADMIT_CARD_REISSUED', 'RESULT_PUBLISHED', 'RESULT_REVISED'] }).notNull(),
    dedupeKey: text('dedupe_key').notNull().unique(),
    payload: jsonb('payload').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('notifications_candidate_idx').on(t.examId, t.candidateId)],
);
