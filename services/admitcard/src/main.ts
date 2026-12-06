import { fileURLToPath } from 'node:url';
import type { Express, Request, Response } from 'express';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUCKETS,
  type ServiceContext,
  type DbOrTx,
  assertSelf,
  badRequest,
  conflict,
  loadExtraConfig,
  logger,
  notFound,
  parseInput,
  principalOf,
  requireDb,
  requireRole,
  runService,
} from '@ph/common';
import { crashKey, ensureCards, generateCard, parseQrToken, qrToken, rollNumber } from './cards.ts';
import { cardCandidates, cardSeats, cards, releases } from './db/schema.ts';

/**
 * admitcard: owns card versions and releases; its worker renders PDFs.
 * Invariant 8 (a replaced card shows as invalid): a new version supersedes the old one in
 * the transaction that creates it, and the QR check answers from the cards table.
 */
const extra = loadExtraConfig(
  z.object({
    CARD_QR_SECRET: z.string().default('card-qr-dev-secret'),
    PUBLIC_BASE_URL: z.string().default('http://localhost:8080'),
  }),
);
const settings = { qrSecret: extra.CARD_QR_SECRET, publicBaseUrl: extra.PUBLIC_BASE_URL, allowFaults: false };

const releaseBody = z.object({
  fault: z.object({ crashAfterCards: z.number().int().positive() }).optional(),
});

async function isReleased(tx: DbOrTx, examId: string): Promise<boolean> {
  const [r] = await tx.select({ examId: releases.examId }).from(releases).where(eq(releases.examId, examId));
  return !!r;
}

function maskName(name: string | null): string {
  if (!name) return '';
  return name
    .split(/\s+/)
    .map((p) => (p.length <= 1 ? p : `${p[0]}${'*'.repeat(Math.min(p.length - 1, 6))}`))
    .join(' ');
}

async function currentCard(svc: ServiceContext, examId: string, candidateId: string) {
  const [card] = await requireDb(svc)
    .select()
    .from(cards)
    .where(and(eq(cards.examId, examId), eq(cards.candidateId, candidateId), sql`${cards.status} in ('PENDING','READY')`));
  return card;
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  // Release: create a PENDING card for every seat holder and queue them in chunks.
  // Idempotent: a second release creates nothing for unchanged candidates.
  app.post('/admin/exams/:examId/admitcards/release', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(releaseBody, req.body ?? {});
    if (body.fault && !svc.config.ALLOW_FAULTS) throw badRequest('Fault injection is disabled (ALLOW_FAULTS=false)');
    if (body.fault) await svc.redis.set(crashKey(examId), body.fault.crashAfterCards);
    const created = await db.transaction(async (tx) => {
      await tx.insert(releases).values({ examId, requestedBy: principalOf(res).sub }).onConflictDoNothing();
      return ensureCards(tx, examId, { reason: 'RELEASE', urgent: false });
    });
    logger.info({ examId, created: created.length }, 'admit cards released');
    res.status(202).json({ created: created.length });
  });

  app.get('/admin/exams/:examId/admitcards/progress', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const r = await db.execute(sql`
      select
        (select count(*)::int from card_seats where exam_id = ${examId}) as seat_holders,
        (select count(*)::int from cards where exam_id = ${examId} and status = 'PENDING') as pending,
        (select count(*)::int from cards where exam_id = ${examId} and status = 'READY') as ready,
        (select count(*)::int from cards where exam_id = ${examId} and status = 'SUPERSEDED') as superseded,
        (select count(*)::int from cards where exam_id = ${examId} and status = 'READY' and ready_at > now() - interval '60 seconds') as ready_last_minute`);
    const row = r.rows[0] as Record<string, number>;
    res.json({
      released: await isReleased(db, examId),
      seatHolders: row.seat_holders,
      pending: row.pending,
      ready: row.ready,
      superseded: row.superseded,
      perMinute: row.ready_last_minute,
      faultArmed: (await svc.redis.exists(crashKey(examId))) === 1,
    });
  });

  app.get('/admin/exams/:examId/candidates/:candidateId/admitcards', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const list = await db
      .select()
      .from(cards)
      .where(and(eq(cards.examId, String(req.params.examId)), eq(cards.candidateId, String(req.params.candidateId))))
      .orderBy(asc(cards.version));
    res.json(list.map((c) => ({ ...c, verifyUrl: `${extra.PUBLIC_BASE_URL}/api/admitcard/public/verify/${qrToken(extra.CARD_QR_SECRET, c.id, c.version)}` })));
  });

  // The candidate's own card: where it is in the queue, or a short-lived download link.
  app.get('/exams/:examId/admitcard', requireRole('candidate'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const candidateId = principalOf(res).sub;
    const card = await currentCard(svc, examId, candidateId);
    if (!card) {
      const released = await isReleased(db, examId);
      res.json({ status: released ? 'NOT_ELIGIBLE' : 'NOT_RELEASED' });
      return;
    }
    if (card.status === 'READY') {
      res.json({ status: 'READY', version: card.version, readyAt: card.readyAt });
      return;
    }
    // Position: pending cards ahead of this one (urgent work is served first).
    const ahead = await db.execute(sql`
      select count(*)::int as n from cards
       where exam_id = ${examId} and status = 'PENDING'
         and (priority = 'URGENT' and ${card.priority} = 'BULK' or (priority = ${card.priority} and id < ${card.id}))`);
    const rate = await db.execute(sql`
      select count(*)::int as n from cards where exam_id = ${examId} and status = 'READY' and ready_at > now() - interval '60 seconds'`);
    const position = (ahead.rows[0] as { n: number }).n + 1;
    const perSecond = (rate.rows[0] as { n: number }).n / 60;
    res.json({ status: 'PENDING', version: card.version, position, etaSeconds: perSecond > 0 ? Math.ceil(position / perSecond) : null });
  });

  app.get('/exams/:examId/admitcard/download', requireRole('candidate'), async (req: Request, res: Response) => {
    const card = await currentCard(svc, String(req.params.examId), principalOf(res).sub);
    if (!card) throw notFound('No admit card');
    if (card.status !== 'READY' || !card.objectKey) throw conflict('Your admit card is still being generated', { status: card.status });
    // Presigned for the owner only, valid for 5 minutes; file bytes never pass through the API.
    res.json({ version: card.version, url: await svc.storage.presignGet(BUCKETS.admitCards, card.objectKey, 300) });
  });

  app.get('/admin/exams/:examId/candidates/:candidateId/admitcard/download', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const candidateId = String(req.params.candidateId);
    assertSelf(res, candidateId);
    const card = await currentCard(svc, String(req.params.examId), candidateId);
    if (!card?.objectKey || card.status !== 'READY') throw notFound('No ready admit card');
    res.json({ version: card.version, url: await svc.storage.presignGet(BUCKETS.admitCards, card.objectKey, 300) });
  });

  // Public QR check: anyone may verify a card, but sees only what a verifier needs (C5).
  app.get('/public/verify/:token', async (req: Request, res: Response) => {
    const parsed = parseQrToken(extra.CARD_QR_SECRET, String(req.params.token));
    if (!parsed) {
      res.status(404).json({ valid: false, reason: 'UNKNOWN_CARD' });
      return;
    }
    const r = await db.execute(sql`
      select k.exam_id, k.candidate_id, k.version, k.status, c.name, s.seat
        from cards k
        left join card_candidates c on c.exam_id = k.exam_id and c.candidate_id = k.candidate_id
        left join card_seats s on s.exam_id = k.exam_id and s.candidate_id = k.candidate_id
       where k.id = ${parsed.cardId} and k.version = ${parsed.version}`);
    const row = r.rows[0] as { exam_id: string; candidate_id: string; version: number; status: string; name: string | null; seat: { centreId: string; shift: number } | null } | undefined;
    if (!row) {
      res.status(404).json({ valid: false, reason: 'UNKNOWN_CARD' });
      return;
    }
    const valid = row.status === 'READY';
    res.json({
      valid,
      status: valid ? 'VALID' : row.status === 'SUPERSEDED' ? 'INVALID_REPLACED' : 'NOT_YET_ISSUED',
      examId: row.exam_id,
      version: row.version,
      rollNumber: rollNumber(row.candidate_id),
      name: maskName(row.name),
      centreId: valid ? row.seat?.centreId : undefined,
      shift: valid ? row.seat?.shift : undefined,
    });
  });
}

await runService({
  name: 'admitcard',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  buckets: [BUCKETS.admitCards],
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    'application.submitted': async ({ tx, envelope, payload }) => {
      const examId = envelope.examId!;
      const updated = await tx
        .insert(cardCandidates)
        .values({ examId, candidateId: payload.candidateId, name: payload.name, appVersion: payload.version })
        .onConflictDoUpdate({
          target: [cardCandidates.examId, cardCandidates.candidateId],
          set: { name: payload.name, appVersion: payload.version },
          setWhere: sql`${cardCandidates.appVersion} < ${payload.version}`,
        })
        .returning({ candidateId: cardCandidates.candidateId });
      if (updated.length && (await isReleased(tx, examId))) {
        await ensureCards(tx, examId, { candidateId: payload.candidateId, reason: 'DETAILS_CHANGED', urgent: true });
      }
    },
    // A new photo after release regenerates only this candidate's card, on the urgent queue (S5).
    'application.photo_updated': async ({ tx, envelope, payload }) => {
      const examId = envelope.examId!;
      const updated = await tx
        .insert(cardCandidates)
        .values({ examId, candidateId: payload.candidateId, photoKey: payload.photoKey, photoSha256: payload.photoSha256, photoVersion: payload.photoVersion })
        .onConflictDoUpdate({
          target: [cardCandidates.examId, cardCandidates.candidateId],
          set: { photoKey: payload.photoKey, photoSha256: payload.photoSha256, photoVersion: payload.photoVersion },
          setWhere: sql`${cardCandidates.photoVersion} < ${payload.photoVersion}`,
        })
        .returning({ candidateId: cardCandidates.candidateId });
      if (updated.length && (await isReleased(tx, examId))) {
        await ensureCards(tx, examId, { candidateId: payload.candidateId, reason: 'PHOTO_CHANGED', urgent: true });
      }
    },
    'allocation.seat_assignment_changed': async ({ tx, envelope, payload }) => {
      const examId = envelope.examId!;
      const updated = await tx
        .insert(cardSeats)
        .values({ examId, candidateId: payload.candidateId, assignmentVersion: payload.assignmentVersion, seat: payload.seat })
        .onConflictDoUpdate({
          target: [cardSeats.examId, cardSeats.candidateId],
          set: { assignmentVersion: payload.assignmentVersion, seat: payload.seat },
          setWhere: sql`${cardSeats.assignmentVersion} < ${payload.assignmentVersion}`,
        })
        .returning({ candidateId: cardSeats.candidateId });
      if (updated.length && (await isReleased(tx, examId))) {
        await ensureCards(tx, examId, { candidateId: payload.candidateId, reason: 'SEAT_CHANGED', urgent: true });
      }
    },
  },
  jobs: {
    'admitcard.generate.urgent': async (job, svc) => {
      for (const id of job.payload.cardIds as string[]) await generateCard(svc, id, settings);
    },
    'admitcard.generate.bulk': async (job, svc) => {
      let ready = 0;
      for (const id of job.payload.cardIds as string[]) {
        if ((await generateCard(svc, id, settings)) === 'ready') ready++;
      }
      logger.info({ chunk: (job.payload.cardIds as string[]).length, ready, attempt: job.attempt }, 'bulk chunk done');
    },
  },
  async onStart(svc) {
    settings.allowFaults = svc.config.ALLOW_FAULTS;
  },
});
