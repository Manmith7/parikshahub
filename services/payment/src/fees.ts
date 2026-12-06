import { and, eq, inArray } from 'drizzle-orm';
import {
  type Database,
  type DbOrTx,
  HttpError,
  clock,
  emitEvent,
  logger,
  scheduleTask,
  uuidv7,
} from '@ph/common';
import { LIVE_ORDER_STATUSES, feeAccounts, gatewayEvents, ledger, objectionFees, orders } from './db/schema.ts';
import type { GatewayClient } from './gateway-client.ts';

export interface FeeSettings {
  examFeePaise: number;
  /** How long an unpaid order stays open before it is cancelled at the gateway. */
  orderTtlMs: number;
  reconcileEveryMs: number;
}

export type Order = typeof orders.$inferSelect;
export const RECONCILE_TASK = 'payment.reconcile-order';

/**
 * Start (or resume) paying the exam fee.
 * Concurrency: the candidate's fee_account row is locked for the decision, and the
 * partial unique index on live orders backs it up. Retrying, double-clicking or
 * paying from two tabs all return the same order: there is never a second chargeable order.
 */
export async function checkout(
  db: Database,
  gateway: GatewayClient,
  settings: FeeSettings,
  examId: string,
  candidateId: string,
): Promise<Order> {
  const order = await db.transaction(async (tx) => {
    const [account] = await tx
      .select()
      .from(feeAccounts)
      .where(and(eq(feeAccounts.examId, examId), eq(feeAccounts.candidateId, candidateId)))
      .for('update');
    if (!account) throw new HttpError(409, 'no_application', 'No application found for this exam yet');
    if (account.status !== 'UNPAID') {
      throw new HttpError(409, 'already_settled', `The exam fee is already ${account.status.toLowerCase()}`);
    }
    const [live] = await tx
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.examId, examId),
          eq(orders.candidateId, candidateId),
          eq(orders.purpose, 'EXAM_FEE'),
          inArray(orders.status, [...LIVE_ORDER_STATUSES]),
        ),
      );
    if (live) return live;

    const now = clock.now(examId);
    const [created] = await tx
      .insert(orders)
      .values({
        id: uuidv7(),
        examId,
        candidateId,
        purpose: 'EXAM_FEE',
        amountPaise: settings.examFeePaise,
        status: 'CREATED',
        createdAt: now,
      })
      .returning();
    await scheduleTask(tx, {
      kind: RECONCILE_TASK,
      examId,
      dueAt: new Date(now.getTime() + settings.reconcileEveryMs),
      payload: { orderId: created!.id },
    });
    return created!;
  });

  return ensureGatewayOrder(db, gateway, order);
}

/**
 * Start (or resume) paying for one objection. Same rules as the exam fee: the objection's
 * fee row is locked, at most one live order per objection (partial unique index), and the
 * gateway order is keyed by our order id.
 */
export async function objectionCheckout(
  db: Database,
  gateway: GatewayClient,
  settings: FeeSettings,
  examId: string,
  candidateId: string,
  objectionId: string,
): Promise<Order> {
  const order = await db.transaction(async (tx) => {
    const [fee] = await tx.select().from(objectionFees).where(eq(objectionFees.objectionId, objectionId)).for('update');
    if (!fee || fee.examId !== examId || fee.candidateId !== candidateId) {
      throw new HttpError(409, 'no_objection', 'No such objection of yours yet: it may still be processing');
    }
    if (fee.status === 'PAID') throw new HttpError(409, 'already_settled', 'This objection is already paid for');
    const [live] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.examId, examId), eq(orders.candidateId, candidateId), eq(orders.purpose, 'OBJECTION'), eq(orders.ref, objectionId), inArray(orders.status, [...LIVE_ORDER_STATUSES])));
    if (live) return live;
    const now = clock.now(examId);
    const [created] = await tx
      .insert(orders)
      .values({ id: uuidv7(), examId, candidateId, purpose: 'OBJECTION', ref: objectionId, amountPaise: fee.amountPaise, status: 'CREATED', createdAt: now })
      .returning();
    await scheduleTask(tx, { kind: RECONCILE_TASK, examId, dueAt: new Date(now.getTime() + settings.reconcileEveryMs), payload: { orderId: created!.id } });
    return created!;
  });
  return ensureGatewayOrder(db, gateway, order);
}

async function ensureGatewayOrder(db: Database, gateway: GatewayClient, order: Order): Promise<Order> {
  if (order.gatewayOrderId) return order;

  // Outside the transaction: never hold a row lock across a network call.
  // The gateway order is keyed by our order id, so this call is safe to repeat.
  const result = await gateway.createOrder(order.id, order.amountPaise);
  const [updated] = result.ok
    ? await db
        .update(orders)
        .set({ gatewayOrderId: result.order.id, status: 'PENDING', updatedAt: new Date() })
        .where(and(eq(orders.id, order.id), inArray(orders.status, ['CREATED', 'UNKNOWN'])))
        .returning()
    : await db
        .update(orders)
        .set({ status: 'UNKNOWN', updatedAt: new Date() })
        .where(and(eq(orders.id, order.id), eq(orders.status, 'CREATED')))
        .returning();
  if (!result.ok) logger.warn({ orderId: order.id, reason: result.reason, detail: result.detail }, 'gateway create-order did not answer; outcome unknown');
  const [current] = updated ? [updated] : await db.select().from(orders).where(eq(orders.id, order.id));
  return current!;
}

export type CaptureOutcome = 'captured' | 'duplicate' | 'unknown_order' | 'double_charge';

/**
 * Apply "the gateway captured money for this order". Called from callbacks and from
 * status reconciliation alike; every source goes through this one function, under a
 * row lock on the order, so duplicates and late arrivals are no-ops.
 */
export async function applyCapture(
  tx: DbOrTx,
  svcName: string,
  publishChannelAlert: (message: string, details: Record<string, unknown>) => Promise<void>,
  input: { orderId: string; gatewayOrderId: string; paymentId: string },
): Promise<CaptureOutcome> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for('update');
  if (!order) return 'unknown_order';
  if (order.status === 'SUCCEEDED') return 'duplicate';

  await tx
    .update(orders)
    .set({ status: 'SUCCEEDED', gatewayOrderId: input.gatewayOrderId, gatewayPaymentId: input.paymentId, updatedAt: new Date() })
    .where(eq(orders.id, order.id));

  if (order.purpose === 'OBJECTION') return captureObjection(tx, svcName, publishChannelAlert, order);

  const charged = await tx
    .insert(ledger)
    .values({ examId: order.examId, candidateId: order.candidateId, kind: 'FEE_CHARGE', amountPaise: order.amountPaise, orderId: order.id })
    .onConflictDoNothing()
    .returning({ id: ledger.id });

  if (charged.length === 0) {
    // Defence in depth: a capture on a second order while the fee was already charged.
    // By construction this cannot happen (a new order exists only after the previous one was
    // cancelled at the gateway), so if it does, record it and tell Finance to refund.
    await tx
      .insert(ledger)
      .values({ examId: order.examId, candidateId: order.candidateId, kind: 'DUPLICATE_CHARGE', amountPaise: order.amountPaise, orderId: order.id })
      .onConflictDoNothing();
    await publishChannelAlert('A second capture arrived for an exam fee that was already charged', {
      orderId: order.id,
      candidateId: order.candidateId,
      examId: order.examId,
      source: svcName,
    });
    return 'double_charge';
  }

  const [account] = await tx
    .update(feeAccounts)
    .set({ status: 'PAID', clearedOrderId: order.id, updatedAt: new Date() })
    .where(and(eq(feeAccounts.examId, order.examId), eq(feeAccounts.candidateId, order.candidateId)))
    .returning();
  await emitEvent(tx, {
    type: 'payment.fee_cleared',
    examId: order.examId,
    aggregateId: order.candidateId,
    payload: {
      candidateId: order.candidateId,
      applicationId: account!.applicationId,
      mode: 'PAID',
      orderId: order.id,
      amountPaise: order.amountPaise,
      clearedAt: clock.now(order.examId).toISOString(),
    },
  });
  return 'captured';
}

async function captureObjection(
  tx: DbOrTx,
  svcName: string,
  publishChannelAlert: (message: string, details: Record<string, unknown>) => Promise<void>,
  order: Order,
): Promise<CaptureOutcome> {
  // One OBJECTION_CHARGE per objection (partial unique index on ref), whichever order paid it.
  const charged = await tx
    .insert(ledger)
    .values({ examId: order.examId, candidateId: order.candidateId, kind: 'OBJECTION_CHARGE', amountPaise: order.amountPaise, orderId: order.id, ref: order.ref })
    .onConflictDoNothing()
    .returning({ id: ledger.id });
  if (charged.length === 0) {
    await tx
      .insert(ledger)
      .values({ examId: order.examId, candidateId: order.candidateId, kind: 'DUPLICATE_CHARGE', amountPaise: order.amountPaise, orderId: order.id, ref: order.ref })
      .onConflictDoNothing();
    await publishChannelAlert('A second capture arrived for an objection fee that was already charged', {
      orderId: order.id,
      objectionId: order.ref,
      candidateId: order.candidateId,
      examId: order.examId,
      source: svcName,
    });
    return 'double_charge';
  }
  await tx.update(objectionFees).set({ status: 'PAID', paidOrderId: order.id }).where(eq(objectionFees.objectionId, order.ref));
  await emitEvent(tx, {
    type: 'payment.objection_fee_paid',
    examId: order.examId,
    aggregateId: order.ref,
    payload: {
      objectionId: order.ref,
      candidateId: order.candidateId,
      orderId: order.id,
      amountPaise: order.amountPaise,
      orderedAt: order.createdAt.toISOString(),
      paidAt: clock.now(order.examId).toISOString(),
    },
  });
  return 'captured';
}

/**
 * Durable timer per open order (on the exam clock). Asks the gateway what really happened,
 * because callbacks can be lost and status queries can lag. Decision rules:
 *   - gateway says paid                  → capture (same path as a callback)
 *   - unpaid and older than the TTL      → cancel at the gateway; only a successful cancel
 *                                          makes the order EXPIRED (a cancel that finds it paid captures)
 *   - otherwise                           → check again later
 */
export async function reconcileOrder(
  tx: DbOrTx,
  svcName: string,
  gateway: GatewayClient,
  settings: FeeSettings,
  alert: (message: string, details: Record<string, unknown>) => Promise<void>,
  orderId: string,
): Promise<void> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
  if (!order || order.status === 'SUCCEEDED' || order.status === 'EXPIRED') return;

  const gw = await gateway.findByReceipt(order.id);
  await tx.insert(gatewayEvents).values({
    orderId: order.id,
    source: 'STATUS_QUERY',
    event: 'status',
    outcome: gw?.status ?? 'not_found',
    payload: (gw ?? {}) as object,
  });

  if (gw?.status === 'paid' && gw.paymentId) {
    await applyCapture(tx, svcName, alert, { orderId: order.id, gatewayOrderId: gw.id, paymentId: gw.paymentId });
    return;
  }

  const ageMs = clock.nowMs(order.examId) - order.createdAt.getTime();
  const expired = ageMs >= settings.orderTtlMs;

  if (gw && gw.status === 'cancelled') {
    await tx.update(orders).set({ status: 'EXPIRED', gatewayOrderId: gw.id, updatedAt: new Date() }).where(eq(orders.id, order.id));
    return;
  }

  if (expired && gw) {
    const result = await gateway.cancel(gw.id);
    await tx.insert(gatewayEvents).values({ orderId: order.id, source: 'CANCEL', event: 'cancel', outcome: result.outcome, payload: result });
    if (result.outcome === 'already_paid') {
      await applyCapture(tx, svcName, alert, { orderId: order.id, gatewayOrderId: gw.id, paymentId: result.paymentId });
    } else {
      await tx.update(orders).set({ status: 'EXPIRED', gatewayOrderId: gw.id, updatedAt: new Date() }).where(eq(orders.id, order.id));
    }
    return;
  }

  if (expired && !gw) {
    // The create request never reached the gateway, so nothing can ever be captured on it.
    await tx.update(orders).set({ status: 'EXPIRED', updatedAt: new Date() }).where(eq(orders.id, order.id));
    return;
  }

  await scheduleTask(tx, {
    kind: RECONCILE_TASK,
    examId: order.examId,
    dueAt: new Date(clock.nowMs(order.examId) + settings.reconcileEveryMs),
    payload: { orderId: order.id },
  });
}

