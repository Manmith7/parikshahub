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
