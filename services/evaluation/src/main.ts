import { fileURLToPath } from 'node:url';
import type { Express, Request, Response } from 'express';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  BUCKETS,
  type ServiceContext,
  badRequest,
  logger,
  notFound,
  parseInput,
  principalOf,
  requireDb,
  requireRole,
  runService,
} from '@ph/common';
import { answerKeys, normalisationVersions, normalisedMarks, objections, responses, scoringRuns, sheetScores } from './db/schema.ts';
import { fileObjections, objectionPaid } from './objections.ts';
import { type KeyEntry, explainKeyChange } from './domain/score.ts';
import { RENORMALISE_TASK, publishKey, renormaliseIn, scoreChunk } from './scoring.ts';

/**
 * evaluation: owns responses, answer keys, scoring runs, sheet scores and normalisation.
 * Invariant 5 (every mark traces back): a normalised mark points to its run, the run to
 * its key version, the score to its sheet, the sheet to its image key and checksum.
 */

const keyBody = z.object({
  shift: z.number().int().min(1).max(3),
  stage: z.enum(['PROVISIONAL', 'FINAL']),
  /** 150 letters A-D: the answer for each question. */
  answers: z.string().regex(/^[ABCD]{150}$/),
  /** Extra accepted answers: { "12": ["C"] } means Q12 accepts its answer or C. */
  alsoAccept: z.record(z.string(), z.array(z.enum(['A', 'B', 'C', 'D']))).default({}),
  /** Question numbers (1-based) dropped: everyone gets the mark. */
  dropped: z.array(z.number().int().min(1).max(150)).default([]),
  reason: z.string().min(1),
  fault: z.object({ crashOnChunk: z.number().int().nonnegative() }).optional(),
});

let service: ServiceContext | undefined;
const crashKey = (runId: string, chunkNo: number) => `fault:scoring:crash:${runId}:${chunkNo}`;

function toEntries(body: z.infer<typeof keyBody>): KeyEntry[] {
  return [...body.answers].map((a, i) => ({
    accepted: [...new Set([a, ...(body.alsoAccept[String(i + 1)] ?? [])])],
    dropped: body.dropped.includes(i + 1),
  }));
}

async function explain(svc: ServiceContext, examId: string, candidateId: string) {
  const db = requireDb(svc);
  const versions = await db
    .select({ id: normalisationVersions.id, versionNo: normalisationVersions.versionNo, stats: normalisationVersions.stats, allFinal: normalisationVersions.allFinal, reason: normalisationVersions.reason })
    .from(normalisationVersions)
    .where(eq(normalisationVersions.examId, examId))
    .orderBy(desc(normalisationVersions.versionNo));
  const marks = await db.select().from(normalisedMarks).where(eq(normalisedMarks.candidateId, candidateId));
  const mine = versions.flatMap((v) => {
    const m = marks.find((x) => x.normId === v.id);
    return m ? [{ v, m }] : [];
  });
  if (mine.length === 0) throw notFound('No marks for this candidate yet');
  const [response] = await db.select().from(responses).where(and(eq(responses.examId, examId), eq(responses.candidateId, candidateId)));
  const keyOf = async (runId: string) => {
    const [r] = await db.select({ keyId: scoringRuns.keyId, keyVersion: scoringRuns.keyVersion, keyStage: scoringRuns.keyStage }).from(scoringRuns).where(eq(scoringRuns.id, runId));
    const [k] = await db.select().from(answerKeys).where(eq(answerKeys.id, r!.keyId));
    return { version: r!.keyVersion, stage: r!.keyStage, entries: k!.entries as KeyEntry[], reason: k!.reason };
  };
  const view = async ({ v, m }: (typeof mine)[number]) => {
    const key = await keyOf(m.runId);
    const stats = v.stats as { shifts: Record<string, unknown>; overall: unknown };
    return {
      normalisationVersion: v.versionNo,
      final: v.allFinal,
      keyVersion: key.version,
      keyStage: key.stage,
      raw: m.raw,
      normalised: m.normalised,
      shiftStats: stats.shifts[String(m.shift)],
      overallStats: stats.overall,
      sheetId: m.sheetId,
      runId: m.runId,
      key,
    };
  };
  const current = await view(mine[0]!);
  // Compare with the latest earlier version that used a different key (e.g. provisional → final).
  const earlier = mine.slice(1).find((x) => x.m.runId !== mine[0]!.m.runId) ?? mine[1];
  const previous = earlier ? await view(earlier) : null;
  const questions = previous && response ? explainKeyChange(response.answers, previous.key.entries, current.key.entries) : [];
  const strip = (x: Awaited<ReturnType<typeof view>>) => {
    const { key, ...rest } = x;
    return { ...rest, keyReason: key.reason };
  };
  return {
    candidateId,
    rollNumber: response?.rollNumber ?? null,
    shift: mine[0]!.m.shift,
    current: strip(current),
    previous: previous ? strip(previous) : null,
    rawChange: previous ? (Number(current.raw) - Number(previous.raw)).toFixed(2) : null,
    normalisedChange: previous ? (Number(current.normalised) - Number(previous.normalised)).toFixed(2) : null,
    questions,
    provenance: response ? { sheetId: response.sheetId, imageKey: response.imageKey, imageSha256: response.imageSha256 } : null,
  };
}

function registerRoutes(app: Express, svc: ServiceContext): void {
  const db = requireDb(svc);

  // Publish a key version (provisional or final) for one shift; scoring of that shift starts at once.
  app.post('/admin/exams/:examId/keys', requireRole('expert', 'admin'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const body = parseInput(keyBody, req.body);
    if (body.fault && !svc.config.ALLOW_FAULTS) throw badRequest('Fault injection is disabled (ALLOW_FAULTS=false)');
    const out = await db.transaction(async (tx) => {
      const r = await publishKey(tx, { examId, shift: body.shift, stage: body.stage, entries: toEntries(body), reason: body.reason, createdBy: principalOf(res).sub });
      // Armed before commit: the chunk jobs only become visible once the transaction commits.
      if (body.fault) await svc.redis.set(crashKey(r.runId, body.fault.crashOnChunk), '1', 'EX', 3600);
      return r;
    });
    res.status(201).json(out);
  });

  app.get('/admin/exams/:examId/keys', requireRole('expert', 'admin', 'helpdesk'), async (req: Request, res: Response) => {
    const rows = await db
      .select()
      .from(answerKeys)
      .where(eq(answerKeys.examId, String(req.params.examId)))
      .orderBy(asc(answerKeys.shift), asc(answerKeys.version));
    res.json(rows);
  });

  app.get('/admin/exams/:examId/scoring/runs', requireRole('expert', 'admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const runs = await db.select().from(scoringRuns).where(eq(scoringRuns.examId, examId)).orderBy(asc(scoringRuns.createdAt));
    const counts = await db
      .select({ runId: sheetScores.runId, n: sql<number>`count(*)::int` })
      .from(sheetScores)
      .where(eq(sheetScores.examId, examId))
      .groupBy(sheetScores.runId);
    const scored = new Map(counts.map((c) => [c.runId, c.n]));
    res.json(runs.map((r) => ({ ...r, scored: scored.get(r.id) ?? 0 })));
  });

  app.get('/admin/exams/:examId/scoring/runs/:runId/scores', requireRole('expert', 'admin'), async (req: Request, res: Response) => {
    const rows = await db
      .select({ sheetId: sheetScores.sheetId, candidateId: sheetScores.candidateId, quarters: sheetScores.quarters, outcome: sheetScores.outcome })
      .from(sheetScores)
      .where(and(eq(sheetScores.examId, String(req.params.examId)), eq(sheetScores.runId, String(req.params.runId))));
    res.json(rows);
  });

  app.get('/admin/exams/:examId/evaluation/summary', requireRole('expert', 'admin', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const byShift = await db
      .select({ shift: responses.shift, n: sql<number>`count(*)::int` })
      .from(responses)
      .where(eq(responses.examId, examId))
      .groupBy(responses.shift);
    const [latest] = await db
      .select()
      .from(normalisationVersions)
      .where(eq(normalisationVersions.examId, examId))
      .orderBy(desc(normalisationVersions.versionNo))
      .limit(1);
    res.json({
      responses: Object.fromEntries(byShift.map((r) => [r.shift, r.n])),
      totalResponses: byShift.reduce((a, r) => a + r.n, 0),
      normalisation: latest ? { versionNo: latest.versionNo, id: latest.id, allFinal: latest.allFinal, count: latest.count, runIds: latest.runIds, stats: latest.stats, reason: latest.reason, objectKey: latest.objectKey, sha256: latest.sha256 } : null,
    });
  });

  // Objections (₹100 each, paid through the payment service).
  const objectionBody = z.object({
    objections: z
      .array(z.object({ question: z.number().int().min(1).max(150), claimed: z.enum(['A', 'B', 'C', 'D']) }))
      .min(1)
      .max(150)
      .refine((l) => new Set(l.map((o) => o.question)).size === l.length, 'One objection per question'),
  });
  app.post('/exams/:examId/objections', requireRole('candidate'), async (req: Request, res: Response) => {
    const body = parseInput(objectionBody, req.body);
    const rows = await db.transaction((tx) => fileObjections(tx, String(req.params.examId), principalOf(res).sub, body.objections));
    res.status(201).json(rows);
  });
  app.get('/exams/:examId/objections', requireRole('candidate'), async (req: Request, res: Response) => {
    res.json(
      await db
        .select()
        .from(objections)
        .where(and(eq(objections.examId, String(req.params.examId)), eq(objections.candidateId, principalOf(res).sub)))
        .orderBy(asc(objections.question)),
    );
  });
  app.get('/admin/exams/:examId/objections/summary', requireRole('admin', 'expert', 'finance', 'helpdesk'), async (req: Request, res: Response) => {
    const examId = String(req.params.examId);
    const rows = await db
      .select({ shift: objections.shift, status: objections.status, n: sql<number>`count(*)::int` })
      .from(objections)
      .where(eq(objections.examId, examId))
      .groupBy(objections.shift, objections.status);
    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + r.n;
    const mostContested = await db
      .select({ shift: objections.shift, question: objections.question, n: sql<number>`count(*)::int`, upheld: sql<number>`(count(*) filter (where ${objections.status} = 'UPHELD'))::int` })
      .from(objections)
      .where(eq(objections.examId, examId))
      .groupBy(objections.shift, objections.question)
      .orderBy(desc(sql`count(*)`))
      .limit(20);
    res.json({ total: rows.reduce((a, r) => a + r.n, 0), byStatus, byShift: rows, mostContested });
  });

  // Helpdesk: "why did my marks change between the provisional and the final result?"
  app.get('/admin/exams/:examId/candidates/:candidateId/marks', requireRole('admin', 'helpdesk', 'expert'), async (req: Request, res: Response) => {
    res.json(await explain(svc, String(req.params.examId), String(req.params.candidateId)));
  });
}

await runService({
  name: 'evaluation',
  migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)),
  buckets: [BUCKETS.exports],
  routes: registerRoutes,
  events: {
    'platform.ping': async ({ envelope }) => {
      logger.info({ eventId: envelope.eventId }, 'platform ping received');
    },
    'scan.sheet_accepted': async ({ tx, envelope, payload }) => {
      await tx
        .insert(responses)
        .values({
          examId: envelope.examId!,
          sheetId: payload.sheetId,
          candidateId: payload.candidateId,
          rollNumber: payload.rollNumber,
          shift: payload.shift,
          answers: payload.answers,
          imageKey: payload.imageKey,
          imageSha256: payload.imageSha256,
        })
        .onConflictDoNothing();
    },
    'payment.objection_fee_paid': async ({ tx, envelope, payload }) => {
      await objectionPaid(tx, envelope.examId!, payload);
    },
  },
  jobs: {
    'scoring.chunk': async (job, svc) => {
      const runId = String(job.payload.runId);
      const chunkNo = Number(job.payload.chunkNo);
      const crash = svc.config.ALLOW_FAULTS && (await svc.redis.getdel(crashKey(runId, chunkNo))) !== null;
      const outcome = await scoreChunk(svc, runId, chunkNo, { crashAfterScores: crash });
      logger.info({ runId, chunkNo, outcome, attempt: job.attempt }, 'scoring chunk');
    },
  },
  tasks: {
    [RENORMALISE_TASK]: async (task, tx) => {
      await renormaliseIn(tx, service!, String(task.payload.examId), String(task.payload.reason));
    },
  },
  async onStart(svc) {
    service = svc;
  },
});
