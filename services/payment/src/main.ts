import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type ServiceContext,
  assertSelf,
  clock,
  emitEvent,
  loadExtraConfig,
  logger,
  notFound,
  principalOf,
  requireDb,
  requireRole,
  runService,
  unauthorized,
} from '@ph/common';
import { feeAccounts, gatewayEvents, ledger, objectionFees, orders, refunds } from './db/schema.ts';
import { type FeeSettings, RECONCILE_TASK, applyCapture, checkout, objectionCheckout, reconcileOrder, type Order } from './fees.ts';
import { payRefund, refundUpheld } from './refunds.ts';
import { createGatewayClient } from './gateway-client.ts';

/**
 * payment: owns exam-fee accounts, gateway orders, everything the gateway reported,
 * and the ledger. Invariant 1 (fee charged at most once) is enforced by the ledger's
 * partial unique index and by never opening a second chargeable order.
 */
const extra = loadExtraConfig(
  z.object({
    PAYMENT_GATEWAY_URL: z.string().default('http://sim-gateway:8080'),
    PAYMENT_GATEWAY_PUBLIC_URL: z.string().default('http://localhost:8090'),
    PAYMENT_NOTIFY_URL: z.string().default('http://gateway:8080/api/payment/webhooks/gateway'),
    GATEWAY_WEBHOOK_SECRET: z.string().default('sim-gateway-dev-secret'),
    GATEWAY_CREATE_TIMEOUT_MS: z.coerce.number().int().default(3_000),
    GATEWAY_REFUND_TIMEOUT_MS: z.coerce.number().int().default(5_000),
    EXAM_FEE_PAISE: z.coerce.number().int().default(50_000),
    ORDER_TTL_MS: z.coerce.number().int().default(15 * 60_000),
    RECONCILE_EVERY_MS: z.coerce.number().int().default(2 * 60_000),
  }),
);

// Set on start, once the broker is connected; used by the reconciliation timer.
let reconcileAlert: (message: string, details: Record<string, unknown>) => Promise<void> = async () => undefined;

const settings: FeeSettings = {
  examFeePaise: extra.EXAM_FEE_PAISE,
  orderTtlMs: extra.ORDER_TTL_MS,
  reconcileEveryMs: extra.RECONCILE_EVERY_MS,
};

const gateway = createGatewayClient({
  baseUrl: extra.PAYMENT_GATEWAY_URL,
  notifyUrl: extra.PAYMENT_NOTIFY_URL,
  secret: extra.GATEWAY_WEBHOOK_SECRET,
  createTimeoutMs: extra.GATEWAY_CREATE_TIMEOUT_MS,
  refundTimeoutMs: extra.GATEWAY_REFUND_TIMEOUT_MS,
});

const callbackBody = z.object({
  eventId: z.string(),
  event: z.enum(['payment.captured', 'payment.failed']),
  orderId: z.string(),
  receipt: z.string().uuid(),
  paymentId: z.string().nullable(),
  amount: z.number().int(),
});

function orderView(o: Order) {
  return {
    orderId: o.id,
    purpose: o.purpose,
    amountPaise: o.amountPaise,
    status: o.status,
    gatewayOrderId: o.gatewayOrderId,
    payUrl: o.gatewayOrderId ? `${extra.PAYMENT_GATEWAY_PUBLIC_URL}/pay/${o.gatewayOrderId}` : null,
    createdAt: o.createdAt,
  };
}

function alerter(svc: ServiceContext) {
  return (message: string, details: Record<string, unknown>) =>
    svc.broker.alert({ severity: 'critical', source: 'payment', code: 'FEE_DOUBLE_CAPTURE', message, details });
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  app.post('/exams/:examId/fee/checkout', requireRole('candidate'), async (req: Request, res: Response) => {
    const order = await checkout(db, gateway, settings, String(req.params.examId), principalOf(res).sub);
    res.status(order.status === 'UNKNOWN' ? 202 : 200).json(orderView(order));
  });

  app.get('/exams/:examId/fee', requireRole('candidate'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const candidateId = principalOf(res).sub;
    const [account] = await db
      .select()
      .from(feeAccounts)
      .where(and(eq(feeAccounts.examId, examId), eq(feeAccounts.candidateId, candidateId)));
    if (!account) throw notFound('No fee account yet: the application may still be processing');
    const list = await db
      .select()
      .from(orders)
      .where(and(eq(orders.examId, examId), eq(orders.candidateId, candidateId)))
      .orderBy(asc(orders.createdAt));
    res.json({ status: account.status, orders: list.map(orderView) });
  });

  // Objection fees: one order per objection, same safeguards as the exam fee.
  app.post('/exams/:examId/objections/:objectionId/checkout', requireRole('candidate'), async (req: Request, res: Response) => {
    const order = await objectionCheckout(db, gateway, settings, String(req.params.examId), principalOf(res).sub, String(req.params.objectionId));
    res.status(order.status === 'UNKNOWN' ? 202 : 200).json(orderView(order));
  });

  app.get('/exams/:examId/objections', requireRole('candidate'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const candidateId = principalOf(res).sub;
    const fees = await db.select().from(objectionFees).where(and(eq(objectionFees.examId, examId), eq(objectionFees.candidateId, candidateId)));
    const mine = await db.select().from(refunds).where(and(eq(refunds.examId, examId), eq(refunds.candidateId, candidateId)));
    const refundOf = new Map(mine.map((r) => [r.objectionId, r]));
    res.json(
      fees.map((f) => {
        const r = refundOf.get(f.objectionId);
        return { objectionId: f.objectionId, amountPaise: f.amountPaise, status: f.status, refund: r ? { status: r.status, gatewayRefundId: r.gatewayRefundId, completedAt: r.completedAt } : null };
      }),
    );
  });

  app.get('/admin/exams/:examId/refunds/summary', requireRole('admin', 'finance'), async (req: Request, res: Response) => {
    const rows = await db
      .select({ status: refunds.status, count: sql<number>`count(*)::int`, totalPaise: sql<number>`coalesce(sum(${refunds.amountPaise}),0)::bigint`, retried: sql<number>`(count(*) filter (where ${refunds.attempts} > 1))::int` })
      .from(refunds)
      .where(eq(refunds.examId, String(req.params.examId)))
      .groupBy(refunds.status);
    res.json(rows);
  });

  // Gateway callbacks. Authenticated by HMAC over the exact bytes received, then applied
  // through the same capture function as status reconciliation.
  app.post('/webhooks/gateway', express.raw({ type: '*/*', limit: '64kb' }), async (req: Request, res: Response) => {
    const raw = req.body as Buffer;
    if (!Buffer.isBuffer(raw) || !gateway.verifySignature(raw, req.header('x-gateway-signature'))) {
      throw unauthorized('Bad gateway signature');
    }
    const cb = callbackBody.parse(JSON.parse(raw.toString('utf8')));
    const outcome = await db.transaction(async (tx) => {
      await tx.insert(gatewayEvents).values({
        orderId: cb.receipt,
        source: 'CALLBACK',
        gatewayEventId: cb.eventId,
        event: cb.event,
        outcome: cb.event,
        payload: cb,
      });
      if (cb.event !== 'payment.captured' || !cb.paymentId) return 'ignored';
      return applyCapture(tx, 'payment', alerter(svc), { orderId: cb.receipt, gatewayOrderId: cb.orderId, paymentId: cb.paymentId });
    });
    logger.info({ orderId: cb.receipt, gatewayEventId: cb.eventId, outcome }, 'gateway callback applied');
    res.json({ received: true, outcome });
  });

  app.get('/admin/exams/:examId/candidates/:candidateId/fee', requireRole('admin', 'finance', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const candidateId = String(req.params.candidateId);
    assertSelf(res, candidateId);
    const where = and(eq(orders.examId, examId), eq(orders.candidateId, candidateId));
    const [account] = await db.select().from(feeAccounts).where(and(eq(feeAccounts.examId, examId), eq(feeAccounts.candidateId, candidateId)));
    const orderRows = await db.select().from(orders).where(where).orderBy(asc(orders.createdAt));
    const ledgerRows = await db.select().from(ledger).where(and(eq(ledger.examId, examId), eq(ledger.candidateId, candidateId)));
    const events = orderRows.length
      ? await db.select().from(gatewayEvents).where(inArray(gatewayEvents.orderId, orderRows.map((o) => o.id)))
      : [];
    res.json({ account: account ?? null, orders: orderRows.map(orderView), ledger: ledgerRows, gatewayEvents: events });
  });

  app.get('/admin/exams/:examId/ledger/summary', requireRole('admin', 'finance'), async (req: Request, res: Response) => {
    const rows = await db
      .select({ kind: ledger.kind, count: sql<number>`count(*)::int`, totalPaise: sql<number>`coalesce(sum(${ledger.amountPaise}),0)::bigint` })
      .from(ledger)
      .where(eq(ledger.examId, String(req.params.examId)))
      .groupBy(ledger.kind);
    res.json(rows);
  });
}

await runService({
  name: 'payment',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  rawBodyPaths: /^\/webhooks\//,
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    // Open the candidate's fee account; a waived fee is cleared at once.
    'application.submitted': async ({ tx, envelope, payload }) => {
      const examId = envelope.examId!;
      const [created] = await tx
        .insert(feeAccounts)
        .values({
          examId,
          candidateId: payload.candidateId,
          applicationId: payload.applicationId,
          status: payload.feeWaiver ? 'WAIVED' : 'UNPAID',
        })
        .onConflictDoNothing()
        .returning();
      if (created?.status === 'WAIVED') {
        await emitEvent(tx, {
          type: 'payment.fee_cleared',
          examId,
          aggregateId: payload.candidateId,
          payload: {
            candidateId: payload.candidateId,
            applicationId: payload.applicationId,
            mode: 'WAIVED',
            orderId: null,
            amountPaise: 0,
            clearedAt: clock.now(examId).toISOString(),
          },
        });
      }
    },
    // An objection the candidate must pay for before it counts.
    'evaluation.objection_created': async ({ tx, envelope, payload }) => {
      await tx
        .insert(objectionFees)
        .values({ objectionId: payload.objectionId, examId: envelope.examId!, candidateId: payload.candidateId, amountPaise: payload.amountPaise, status: 'UNPAID' })
        .onConflictDoNothing();
    },
    'evaluation.objection_decided': async ({ tx, envelope, payload }) => {
      if (payload.outcome === 'UPHELD') await refundUpheld(tx, envelope.examId!, payload);
    },
  },
  jobs: {
    'payment.refund': async (job, svc) => {
      const outcome = await payRefund(requireDb(svc), gateway, String(job.payload.refundId));
      logger.info({ refundId: job.payload.refundId, outcome, attempt: job.attempt }, 'refund job');
    },
  },
  tasks: {
    [RECONCILE_TASK]: async (task, tx) => {
      await reconcileOrder(tx, 'payment', gateway, settings, reconcileAlert, String(task.payload.orderId));
    },
  },
  async onStart(svc) {
    reconcileAlert = alerter(svc);
  },
});
