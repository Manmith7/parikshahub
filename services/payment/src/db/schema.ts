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

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** The candidate's exam-fee position. Created when their application arrives. */
export const feeAccounts = pgTable(
  'fee_accounts',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    status: text('status', { enum: ['UNPAID', 'PAID', 'WAIVED'] }).notNull(),
    clearedOrderId: uuid('cleared_order_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

export const LIVE_ORDER_STATUSES = ['CREATED', 'PENDING', 'UNKNOWN', 'SUCCEEDED'] as const;

/**
 * One gateway order per payment attempt. The partial unique index allows at most one
 * live order per (candidate, purpose, ref): a new order can exist only after the previous
 * one was EXPIRED, i.e. cancelled at the gateway, where it can no longer be captured.
 */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    purpose: text('purpose', { enum: ['EXAM_FEE', 'OBJECTION'] }).notNull(),
    ref: text('ref').notNull().default(''),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['CREATED', 'PENDING', 'UNKNOWN', 'SUCCEEDED', 'EXPIRED'] }).notNull(),
    gatewayOrderId: text('gateway_order_id').unique(),
    gatewayPaymentId: text('gateway_payment_id'),
    /** On the exam clock; drives expiry. */
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('orders_one_live_idx')
      .on(t.examId, t.candidateId, t.purpose, t.ref)
      .where(sql`${t.status} in ('CREATED','PENDING','UNKNOWN','SUCCEEDED')`),
    index('orders_candidate_idx').on(t.examId, t.candidateId),
  ],
);

/** Everything the gateway told us, by callback or status query, kept for audit. */
export const gatewayEvents = pgTable(
  'gateway_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    orderId: uuid('order_id'),
    source: text('source', { enum: ['CALLBACK', 'STATUS_QUERY', 'CANCEL'] }).notNull(),
    gatewayEventId: text('gateway_event_id'),
    event: text('event').notNull(),
    outcome: text('outcome').notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('gateway_events_order_idx').on(t.orderId)],
);

/**
 * Money movements. The partial unique indexes are invariant 1 in the database:
 * at most one FEE_CHARGE per candidate per exam, and one entry of a kind per order.
 */
export const ledger = pgTable(
  'ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    kind: text('kind', { enum: ['FEE_CHARGE', 'DUPLICATE_CHARGE', 'OBJECTION_CHARGE', 'OBJECTION_REFUND'] }).notNull(),
    amountPaise: integer('amount_paise').notNull(),
    orderId: uuid('order_id').notNull(),
    ref: text('ref').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ledger_one_fee_charge_idx')
      .on(t.examId, t.candidateId)
      .where(sql`${t.kind} = 'FEE_CHARGE'`),
    uniqueIndex('ledger_order_kind_idx').on(t.orderId, t.kind),
    // One charge and at most one refund per objection, whatever order they came through.
    uniqueIndex('ledger_one_objection_charge_idx')
      .on(t.examId, t.ref)
      .where(sql`${t.kind} = 'OBJECTION_CHARGE'`),
    uniqueIndex('ledger_one_objection_refund_idx')
      .on(t.examId, t.ref)
      .where(sql`${t.kind} = 'OBJECTION_REFUND'`),
  ],
);

/** Objection fees owed, copied from evaluation.objection_created: what a checkout may charge for. */
export const objectionFees = pgTable(
  'objection_fees',
  {
    objectionId: uuid('objection_id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['UNPAID', 'PAID'] }).notNull(),
    paidOrderId: uuid('paid_order_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('objection_fees_candidate_idx').on(t.examId, t.candidateId)],
);

/**
 * One refund per upheld objection (unique), created when the decision arrives. Its id is
 * the idempotency key sent to the gateway on every attempt, so a retry after a timeout or a
 * lost response can never refund twice.
 */
export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    objectionId: uuid('objection_id').notNull().unique(),
    orderId: uuid('order_id').notNull(),
    gatewayPaymentId: text('gateway_payment_id').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['PENDING', 'DONE'] }).notNull(),
    gatewayRefundId: text('gateway_refund_id'),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [index('refunds_exam_status_idx').on(t.examId, t.status)],
);
