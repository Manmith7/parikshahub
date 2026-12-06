import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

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

/** Who can be reached, and how: from application.submitted (latest version wins). */
export const recipients = pgTable(
  'recipients',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    whatsappOptIn: boolean('whatsapp_opt_in').notNull(),
    appVersion: integer('app_version').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] }), index('recipients_roll_idx').on(t.examId, t.rollNumber)],
);

/** Result revisions as staged (claim check to the entries file); planned once published. */
export const resultRevisions = pgTable(
  'result_revisions',
  {
    examId: text('exam_id').notNull(),
    revNo: integer('rev_no').notNull(),
    publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
    objectKey: text('object_key').notNull(),
    sha256: text('sha256').notNull(),
    count: integer('count').notNull(),
    reason: text('reason').notNull(),
    plannedAt: timestamp('planned_at', { withTimezone: true }),
    planned: integer('planned'),
  },
  (t) => [primaryKey({ columns: [t.examId, t.revNo] })],
);

/**
 * One row per thing a candidate must be told. dedupe_key makes each notification exist
 * once however often its cause is redelivered (e.g. `card:<cardId>:v<version>`).
 * Reached = at least one channel confirmed delivery (invariant 9).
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
    status: text('status', { enum: ['PENDING', 'DELIVERED', 'UNREACHED'] }).notNull().default('PENDING'),
    deliveredVia: text('delivered_via'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('notifications_candidate_idx').on(t.examId, t.candidateId), index('notifications_status_idx').on(t.status)],
);

/**
 * One send of one notification on one channel. UNIQUE (notification, channel): the
 * database itself makes a second send on the same channel impossible (invariant 9).
 *
 *   QUEUED → SENDING → SENT → DELIVERED            receipt arrived
 *                         ↘ EXPIRED                  no receipt in time (silently dropped?)
 *                    → UNKNOWN → DELIVERED | EXPIRED  the vendor call timed out: maybe sent, never re-sent
 *                    → FAILED                        vendor refused it, or a FAILED receipt
 * A notification with no DELIVERED send and every send finished moves to its next channel.
 */
export const deliveries = pgTable(
  'deliveries',
  {
    id: uuid('id').primaryKey(),
    notificationId: uuid('notification_id').notNull(),
    examId: text('exam_id').notNull(),
    channel: text('channel', { enum: ['SMS', 'WHATSAPP'] }).notNull(),
    status: text('status', { enum: ['QUEUED', 'SENDING', 'SENT', 'UNKNOWN', 'DELIVERED', 'FAILED', 'EXPIRED'] }).notNull(),
    to: text('to').notNull(),
    body: text('body').notNull(),
    vendorMessageId: text('vendor_message_id'),
    error: text('error'),
    queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
    sendingAt: timestamp('sending_at', { withTimezone: true }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    unique('deliveries_one_per_channel').on(t.notificationId, t.channel),
    index('deliveries_vendor_idx').on(t.vendorMessageId),
    index('deliveries_open_idx').on(t.status, t.sentAt),
  ],
);
