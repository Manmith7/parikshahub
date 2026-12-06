import { and, eq, sql } from 'drizzle-orm';
import { type Database, type Tx, emitEvent, enqueueJobs, logger, uuidv7 } from '@ph/common';
import { ledger, objectionFees, orders, refunds } from './db/schema.ts';
import type { GatewayClient } from './gateway-client.ts';

/**
 * An objection was upheld: record the refund we owe (one per objection, unique) and queue
 * the job that pays it. A redelivered or repeated decision finds the row and does nothing.
 */
export async function refundUpheld(tx: Tx, examId: string, p: { objectionId: string; candidateId: string }): Promise<'queued' | 'exists'> {
  const [fee] = await tx.select().from(objectionFees).where(eq(objectionFees.objectionId, p.objectionId));
  // The decision only follows a captured fee, so this means the capture is not committed here yet: retry.
  if (fee?.status !== 'PAID' || !fee.paidOrderId) throw new Error(`objection ${p.objectionId} is upheld but its fee is not recorded as paid yet`);
  const [order] = await tx.select().from(orders).where(eq(orders.id, fee.paidOrderId));
  if (!order?.gatewayPaymentId) throw new Error(`order ${fee.paidOrderId} has no gateway payment id`);
  const [created] = await tx
    .insert(refunds)
    .values({ id: uuidv7(), examId, candidateId: p.candidateId, objectionId: p.objectionId, orderId: order.id, gatewayPaymentId: order.gatewayPaymentId, amountPaise: order.amountPaise, status: 'PENDING' })
    .onConflictDoNothing()
    .returning();
  if (!created) return 'exists';
  // The job id is the refund id, so even a re-enqueue is recognisable.
  await enqueueJobs(tx, [{ queue: 'payment.refund', examId, aggregateId: p.objectionId, jobId: created.id, payload: { refundId: created.id } }]);
  return 'queued';
}

/**
 * Pay one refund. Every attempt sends the refund's own id as the idempotency key, so if an
 * earlier attempt reached the gateway and only its answer was lost, the gateway returns that
 * same refund rather than paying again. Only an answer from the gateway marks it DONE.
 */
export async function payRefund(db: Database, gateway: GatewayClient, refundId: string): Promise<'done' | 'already' | 'missing'> {
  const [r] = await db.update(refunds).set({ attempts: sql`${refunds.attempts} + 1` }).where(eq(refunds.id, refundId)).returning();
  if (!r) return 'missing';
  if (r.status === 'DONE') return 'already';
  const out = await gateway.refund(r.gatewayPaymentId, r.amountPaise, r.id); // throws → retried with the same key
  return db.transaction(async (tx) => {
    const [done] = await tx
      .update(refunds)
      .set({ status: 'DONE', gatewayRefundId: out.id, completedAt: new Date() })
      .where(and(eq(refunds.id, r.id), eq(refunds.status, 'PENDING')))
      .returning();
    if (!done) return 'already';
    await tx
      .insert(ledger)
      .values({ examId: r.examId, candidateId: r.candidateId, kind: 'OBJECTION_REFUND', amountPaise: r.amountPaise, orderId: r.orderId, ref: r.objectionId })
      .onConflictDoNothing();
    await emitEvent(tx, {
      type: 'payment.refund_completed',
      examId: r.examId,
      aggregateId: r.objectionId,
      payload: { objectionId: r.objectionId, candidateId: r.candidateId, refundId: r.id, gatewayRefundId: out.id, amountPaise: r.amountPaise },
    });
    logger.info({ refundId: r.id, objectionId: r.objectionId, gatewayRefundId: out.id, attempts: r.attempts }, 'objection fee refunded');
    return 'done';
  });
}
