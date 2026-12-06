import { fileURLToPath } from 'node:url';
import type { Express, Request, Response } from 'express';
import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUCKETS,
  HttpError,
  type ServiceContext,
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
import { rollNumber } from '@ph/contracts';
import { completedRuns, meritEntries, normVersions, resultCandidates, revisions, shiftClosures } from './db/schema.ts';
import { PUBLISH_TASK, checkGate, markPublished, stageRevision } from './publication.ts';
import { rebuildMerit } from './rebuild.ts';

/**
 * results: owns result revisions, merit lists and the publication process. It never serves
 * the public: lookup does, from a time-gated read model, so result day does not depend on
 * this service (or scoring) being up.
 */
const extra = loadExtraConfig(z.object({ PUBLISH_MIN_LEAD_MS: z.coerce.number().int().default(60_000) }));

const revisionBody = z.object({
  publishAt: z.iso.datetime({ offset: true }),
  reason: z.string().min(1).default('Final result'),
});

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  app.get('/admin/exams/:examId/results/gate', requireRole('admin'), async (req: Request, res: Response) => {
    const { report } = await db.transaction((tx) => checkGate(tx, svc, String(req.params.examId)));
    res.json(report);
  });

  // Stage a revision at a future publish time. Refused (409, with reasons) unless the gate passes.
  app.post('/admin/exams/:examId/results/revisions', requireRole('admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(revisionBody, req.body);
    const out = await stageRevision(svc, examId, { publishAt: new Date(body.publishAt), reason: body.reason, createdBy: principalOf(res).sub, minLeadMs: extra.PUBLISH_MIN_LEAD_MS });
    if (!out.ok) throw conflict('Publication gate failed', out.gate);
    res.status(201).json(out);
  });

  app.get('/admin/exams/:examId/results/revisions', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    res.json(await db.select().from(revisions).where(eq(revisions.examId, String(req.params.examId))).orderBy(asc(revisions.revNo)));
  });

  // Helpdesk: a caller quotes their roll number; staff need the candidate id behind it.
  app.get('/admin/exams/:examId/candidates/by-roll/:roll', requireRole('admin', 'helpdesk', 'finance'), async (req: Request, res: Response) => {
    const [c] = await db
      .select({ candidateId: resultCandidates.candidateId, rollNumber: resultCandidates.rollNumber, name: resultCandidates.name })
      .from(resultCandidates)
      .where(and(eq(resultCandidates.examId, String(req.params.examId)), eq(resultCandidates.rollNumber, String(req.params.roll).toUpperCase())));
    if (!c) throw notFound('No candidate with that roll number');
    res.json(c);
  });

  // Scenario 18. Losing the merit list: a fault switch, only where ALLOW_FAULTS is on.
  app.delete('/admin/exams/:examId/results/merit', requireRole('admin'), async (req: Request, res: Response) => {
    if (!svc.config.ALLOW_FAULTS) throw new HttpError(403, 'faults_disabled', 'Fault injection is disabled (ALLOW_FAULTS=false)');
    const gone = await db.delete(meritEntries).where(eq(meritEntries.examId, String(req.params.examId))).returning({ revNo: meritEntries.revNo });
    logger.warn({ examId: req.params.examId, rows: gone.length }, 'merit list deleted (fault injection)');
    res.json({ deleted: gone.length });
  });

  // Rebuild every revision's merit list from this service's own history; written back only where it matches the published hash.
  app.post('/admin/exams/:examId/results/merit/rebuild', requireRole('admin'), async (req: Request, res: Response) => {
    const revisionsRebuilt = await rebuildMerit(svc, String(req.params.examId));
    res.json({ ok: revisionsRebuilt.every((r) => r.matches), revisions: revisionsRebuilt });
  });

  app.get('/admin/exams/:examId/results/revisions/:revNo/merit', requireRole('admin', 'helpdesk'), async (req: Request, res: Response) => {
    const limit = Math.min(Number(req.query.limit ?? 100), 20_000);
    const offset = Number(req.query.offset ?? 0);
    const rows = await db
      .select()
      .from(meritEntries)
      .where(and(eq(meritEntries.examId, String(req.params.examId)), eq(meritEntries.revNo, Number(req.params.revNo))))
      .orderBy(asc(meritEntries.rank), asc(meritEntries.rollNumber))
      .limit(limit)
      .offset(offset);
    res.json(rows);
  });
}

await runService({
  name: 'results',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  buckets: [BUCKETS.exports],
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    'application.submitted': async ({ tx, envelope, payload }) => {
      const row = { examId: envelope.examId!, candidateId: payload.candidateId, rollNumber: rollNumber(payload.candidateId), name: payload.name, dob: payload.dob, appVersion: payload.version };
      await tx
        .insert(resultCandidates)
        .values(row)
        .onConflictDoUpdate({ target: [resultCandidates.examId, resultCandidates.candidateId], set: row, setWhere: sql`${resultCandidates.appVersion} < ${payload.version}` });
    },
    'scan.shift_closed': async ({ tx, envelope, payload }) => {
      await tx.insert(shiftClosures).values({ examId: envelope.examId!, shift: payload.shift, acceptedCount: payload.acceptedCount }).onConflictDoNothing();
    },
    'evaluation.scoring_run_completed': async ({ tx, envelope, payload }) => {
      await tx
        .insert(completedRuns)
        .values({ examId: envelope.examId!, runId: payload.runId, shift: payload.shift, keyVersion: payload.keyVersion, keyStage: payload.keyStage, sheets: payload.sheets })
        .onConflictDoNothing();
    },
    'evaluation.normalisation_computed': async ({ tx, envelope, payload }) => {
      await tx
        .insert(normVersions)
        .values({ examId: envelope.examId!, id: payload.versionId, versionNo: payload.versionNo, runIds: payload.runIds, objectKey: payload.objectKey, sha256: payload.sha256, count: payload.count, allFinal: payload.allFinal, reason: payload.reason })
        .onConflictDoNothing();
    },
  },
  tasks: {
    [PUBLISH_TASK]: async (task, tx) => {
      await markPublished(tx, String(task.payload.examId), Number(task.payload.revNo));
    },
  },
});
