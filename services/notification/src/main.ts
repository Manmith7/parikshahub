import { fileURLToPath } from 'node:url';
import express, { type Express, type Request, type Response } from 'express';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUCKETS,
  HttpError,
  type ServiceContext,
  type Tx,
  loadExtraConfig,
  logger,
  notFound,
  principalOf,
  requireDb,
  requireRole,
  runService,
  sha256Hex,
} from '@ph/common';
import { rollNumber } from '@ph/contracts';
import { deliveries, notifications, opsAlerts, recipients, resultRevisions } from './db/schema.ts';
import { type Channel, type NotificationInput, type Settings, applyReceipt, planNotifications, sendChunk, sweep, verifySignature } from './delivery.ts';

/**
 * notification: owns notifications, per-channel deliveries and vendor receipts (SMS, WhatsApp),
 * and the operational alert log.
 *
 * Result day: when a revision is published, every candidate in it gets one notification;
 * its first send goes on WhatsApp (opted in) or SMS (within the SMS vendor's capacity for
 * the window), from workers fed by the notify.* queues. Receipts confirm delivery; a send
 * without a receipt in time is presumed lost and the other channel is tried (scenario 13).
 */
const extra = loadExtraConfig(
  z.object({
    SMS_VENDOR_URL: z.string().default('http://sim-sms:8080'),
    SMS_API_KEY: z.string().default('sim-sms-dev-key'),
    SMS_WEBHOOK_SECRET: z.string().default('sim-sms-dev-secret'),
    WHATSAPP_VENDOR_URL: z.string().default('http://sim-whatsapp:8080'),
    WHATSAPP_API_KEY: z.string().default('sim-whatsapp-dev-key'),
    WHATSAPP_WEBHOOK_SECRET: z.string().default('sim-whatsapp-dev-secret'),
    SMS_RATE_PER_SECOND: z.coerce.number().int().positive().default(95),
    NOTIFY_WINDOW_SECONDS: z.coerce.number().int().positive().default(1_800),
    SMS_RECEIPT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(600),
    WHATSAPP_RECEIPT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(900),
    VENDOR_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
    SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(3_000),
    PUBLIC_BASE_URL: z.string().default('http://localhost:8080'),
  }),
);

const settings: Settings = {
  vendors: {
    SMS: { url: extra.SMS_VENDOR_URL, apiKey: extra.SMS_API_KEY, webhookSecret: extra.SMS_WEBHOOK_SECRET },
    WHATSAPP: { url: extra.WHATSAPP_VENDOR_URL, apiKey: extra.WHATSAPP_API_KEY, webhookSecret: extra.WHATSAPP_WEBHOOK_SECRET },
  },
  smsRatePerSecond: extra.SMS_RATE_PER_SECOND,
  notifyWindowSeconds: extra.NOTIFY_WINDOW_SECONDS,
  receiptTimeoutSeconds: { SMS: extra.SMS_RECEIPT_TIMEOUT_SECONDS, WHATSAPP: extra.WHATSAPP_RECEIPT_TIMEOUT_SECONDS },
  vendorTimeoutMs: extra.VENDOR_TIMEOUT_MS,
  publicBaseUrl: extra.PUBLIC_BASE_URL,
};

interface ResultDoc {
  rollNumber: string;
  name: string;
  raw: string;
  normalised: string;
  rank: number;
  of: number;
  revNo: number;
  reason: string;
}

async function readRevision(svc: ServiceContext, rev: typeof resultRevisions.$inferSelect): Promise<ResultDoc[]> {
  const file = await svc.storage.getBytes(BUCKETS.exports, rev.objectKey);
  if (sha256Hex(file) !== rev.sha256) throw new Error(`revision file ${rev.objectKey} does not match its checksum`);
  const docs = file.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as ResultDoc);
  if (docs.length !== rev.count) throw new Error(`revision file has ${docs.length} entries, expected ${rev.count}`);
  return docs;
}

/**
 * Notify every candidate in a newly published revision; for a correction, only those whose
 * result changed. Idempotent: planned once per revision, one notification per candidate.
 */
async function planRevision(tx: Tx, svc: ServiceContext, examId: string, revNo: number): Promise<void> {
  const [rev] = await tx.select().from(resultRevisions).where(and(eq(resultRevisions.examId, examId), eq(resultRevisions.revNo, revNo))).for('update');
  // Published before its staging event arrived here: retry later rather than lose it.
  if (!rev) throw new Error(`revision ${revNo} of ${examId} not known yet`);
  if (rev.plannedAt) return;
  const docs = await readRevision(svc, rev);
  let changed: Set<string> | null = null;
  if (revNo > 1) {
    const [prev] = await tx.select().from(resultRevisions).where(and(eq(resultRevisions.examId, examId), eq(resultRevisions.revNo, revNo - 1)));
    if (!prev) throw new Error(`revision ${revNo - 1} of ${examId} not known yet`);
    const before = new Map((await readRevision(svc, prev)).map((d) => [d.rollNumber, d]));
    changed = new Set(docs.filter((d) => {
      const b = before.get(d.rollNumber);
      return !b || b.raw !== d.raw || b.normalised !== d.normalised || b.rank !== d.rank;
    }).map((d) => d.rollNumber));
  }
  const people = await tx.select().from(recipients).where(eq(recipients.examId, examId));
  const byRoll = new Map(people.map((p) => [p.rollNumber, p]));
  const kind = revNo === 1 ? 'RESULT_PUBLISHED' : 'RESULT_REVISED';
  const items: NotificationInput[] = [];
  let missing = 0;
  for (const d of docs) {
    if (changed && !changed.has(d.rollNumber)) continue;
    const p = byRoll.get(d.rollNumber);
    if (!p) {
      missing++;
      continue;
    }
    items.push({
      examId,
      candidateId: p.candidateId,
      kind,
      dedupeKey: `result:${examId}:rev${revNo}:${p.candidateId}`,
      payload: { examId, revNo, reason: d.reason, rollNumber: d.rollNumber, name: d.name, raw: d.raw, normalised: d.normalised, rank: d.rank, of: d.of },
      phone: p.phone,
      whatsappOptIn: p.whatsappOptIn,
    });
  }
  // Every candidate in a result has applied, so a missing contact means the application event is still on its way.
  if (missing) throw new Error(`${missing} candidates in revision ${revNo} have no contact details yet`);
  const planned = await planNotifications(tx, settings, items);
  await tx.update(resultRevisions).set({ plannedAt: new Date(), planned }).where(and(eq(resultRevisions.examId, examId), eq(resultRevisions.revNo, revNo)));
  logger.info({ examId, revNo, planned, kind }, 'result notifications planned');
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  app.get('/alerts', requireRole('admin'), async (req: Request, res: Response) => {
    const openOnly = req.query.open === 'true';
    const rows = await db
      .select()
      .from(opsAlerts)
      .where(openOnly ? isNull(opsAlerts.acknowledgedAt) : undefined)
      .orderBy(desc(opsAlerts.raisedAt))
      .limit(200);
    res.json(rows);
  });

  app.post('/alerts/:eventId/ack', requireRole('admin'), async (req: Request, res: Response) => {
    const [row] = await db
      .update(opsAlerts)
      .set({ acknowledgedAt: new Date(), acknowledgedBy: principalOf(res).sub })
      .where(and(eq(opsAlerts.eventId, String(req.params.eventId)), isNull(opsAlerts.acknowledgedAt)))
      .returning();
    if (!row) throw notFound('No open alert with that id');
    res.json(row);
  });

  // Vendor delivery receipts, authenticated by HMAC over the exact bytes received.
  for (const [path, channel] of [['sms', 'SMS'], ['whatsapp', 'WHATSAPP']] as const) {
    app.post(`/webhooks/${path}`, express.raw({ type: '*/*', limit: '64kb' }), async (req: Request, res: Response) => {
      const raw = req.body as Buffer;
      if (!Buffer.isBuffer(raw) || !verifySignature(settings.vendors[channel].webhookSecret, raw, req.header('x-signature'))) {
        throw new HttpError(401, 'bad_signature', 'Receipt signature does not verify');
      }
      const body = z.object({ clientRef: z.string(), status: z.string() }).parse(JSON.parse(raw.toString('utf8')));
      const known = await applyReceipt(svc, channel as Channel, body);
      res.json({ ok: true, known });
    });
  }

  app.get('/admin/exams/:examId/notifications/summary', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const n = await db
      .select({ kind: notifications.kind, status: notifications.status, via: notifications.deliveredVia, count: sql<number>`count(*)::int` })
      .from(notifications)
      .where(eq(notifications.examId, examId))
      .groupBy(notifications.kind, notifications.status, notifications.deliveredVia);
    const d = await db
      .select({ channel: deliveries.channel, status: deliveries.status, count: sql<number>`count(*)::int` })
      .from(deliveries)
      .where(eq(deliveries.examId, examId))
      .groupBy(deliveries.channel, deliveries.status);
    const revs = await db.select().from(resultRevisions).where(eq(resultRevisions.examId, examId)).orderBy(asc(resultRevisions.revNo));
    res.json({ notifications: n, deliveries: d, revisions: revs.map((r) => ({ revNo: r.revNo, count: r.count, planned: r.planned, plannedAt: r.plannedAt })) });
  });

  app.get('/admin/exams/:examId/candidates/:candidateId/notifications', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const list = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.examId, String(req.params.examId)), eq(notifications.candidateId, String(req.params.candidateId))))
      .orderBy(asc(notifications.createdAt));
    const sends = list.length ? await db.select().from(deliveries).where(inArray(deliveries.notificationId, list.map((x) => x.id))).orderBy(asc(deliveries.queuedAt)) : [];
    res.json(
      list.map((x) => ({
        id: x.id,
        kind: x.kind,
        status: x.status,
        deliveredVia: x.deliveredVia,
        deliveredAt: x.deliveredAt,
        createdAt: x.createdAt,
        sends: sends.filter((s) => s.notificationId === x.id).map((s) => ({ channel: s.channel, status: s.status, sentAt: s.sentAt, finishedAt: s.finishedAt, error: s.error })),
      })),
    );
  });
}

await runService({
  name: 'notification',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  rawBodyPaths: /^\/webhooks\//,
  routes: registerRoutes,
  onStart: async (svc) => {
    if (svc.config.ROLE !== 'api') return;
    const timer = setInterval(() => {
      sweep(svc, settings).catch((err) => logger.error({ err }, 'notification sweep failed'));
    }, extra.SWEEP_INTERVAL_MS);
    timer.unref();
  },
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    'application.submitted': async ({ tx, envelope, payload }) => {
      const row = {
        examId: envelope.examId!,
        candidateId: payload.candidateId,
        rollNumber: rollNumber(payload.candidateId),
        name: payload.name,
        phone: payload.phone,
        whatsappOptIn: payload.whatsappOptIn,
        appVersion: payload.version,
      };
      await tx
        .insert(recipients)
        .values(row)
        .onConflictDoUpdate({ target: [recipients.examId, recipients.candidateId], set: row, setWhere: sql`${recipients.appVersion} < ${payload.version}` });
    },
    // One notification per card version, however many times the event is redelivered.
    'admitcard.reissued': async ({ tx, envelope, payload }) => {
      const examId = envelope.examId!;
      const [p] = await tx.select().from(recipients).where(and(eq(recipients.examId, examId), eq(recipients.candidateId, payload.candidateId)));
      if (!p) throw new Error(`no contact details yet for candidate ${payload.candidateId}`);
      await planNotifications(tx, settings, [
        {
          examId,
          candidateId: payload.candidateId,
          kind: 'ADMIT_CARD_REISSUED',
          dedupeKey: `card:${payload.cardId}:v${payload.version}`,
          payload: { ...payload, examId },
          phone: p.phone,
          whatsappOptIn: p.whatsappOptIn,
        },
      ]);
    },
    'results.revision_staged': async ({ tx, envelope, payload }) => {
      await tx
        .insert(resultRevisions)
        .values({ examId: envelope.examId!, revNo: payload.revNo, publishAt: new Date(payload.publishAt), objectKey: payload.objectKey, sha256: payload.sha256, count: payload.count, reason: payload.reason })
        .onConflictDoNothing();
    },
    'results.revision_published': async ({ tx, envelope, payload }, svc) => {
      await planRevision(tx, svc, envelope.examId!, payload.revNo);
    },
    'ops.alert': async ({ tx, envelope, payload }) => {
      await tx
        .insert(opsAlerts)
        .values({
          eventId: envelope.eventId,
          severity: payload.severity,
          source: payload.source,
          code: payload.code,
          message: payload.message,
          details: payload.details ?? null,
          traceId: envelope.traceId,
          raisedAt: new Date(envelope.occurredAt),
        })
        .onConflictDoNothing();
      logger.warn({ code: payload.code, source: payload.source }, `ops alert: ${payload.message}`);
    },
  },
  jobs: {
    'notify.sms': async ({ payload }, svc) => sendChunk(svc, settings, 'SMS', payload.deliveryIds as string[]),
    'notify.whatsapp': async ({ payload }, svc) => sendChunk(svc, settings, 'WHATSAPP', payload.deliveryIds as string[]),
  },
});
