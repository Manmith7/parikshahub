import { fileURLToPath } from 'node:url';
import type { Express, Request, Response } from 'express';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { logger, notFound, uuidv7, principalOf, requireDb, requireRole, runService, type ServiceContext } from '@ph/common';
import { notifications, opsAlerts } from './db/schema.ts';

/**
 * notification: owns notifications, per-channel deliveries and vendor receipts (SMS, WhatsApp),
 * and the operational alert log. Channel workers arrive with result-day work (phase P7).
 */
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
}

await runService({
  name: 'notification',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    // One notification per card version, however many times the event is redelivered.
    'admitcard.reissued': async ({ tx, envelope, payload }) => {
      await tx
        .insert(notifications)
        .values({
          id: uuidv7(),
          examId: envelope.examId!,
          candidateId: payload.candidateId,
          kind: 'ADMIT_CARD_REISSUED',
          dedupeKey: `card::v`,
          payload,
        })
        .onConflictDoNothing();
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
});
