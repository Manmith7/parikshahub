import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { BUCKETS, type JobInput, type ServiceContext, type Tx, clock, emitEvent, enqueueJobs, logger, requireDb, scheduleTask, sha256Hex, uuidv7 } from '@ph/common';
import { answerKeys, normalisationVersions, normalisedMarks, responses, scoringChunks, scoringRuns, sheetScores } from './db/schema.ts';
import { normalise } from './domain/normalise.ts';
import { decideObjections } from './objections.ts';
import { type KeyEntry, scoreSheet } from './domain/score.ts';

export const CHUNK_SIZE = 1_000;

/** Serialises key publication, run completion and normalisation for one exam. */
async function lockExam(tx: Tx, examId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(727300, hashtext(${examId}))`);
}

/**
 * Publish a new key version for a shift and start scoring every accepted sheet of that shift
 * against it, in one transaction: the run exists if and only if the key does.
 */
export async function publishKey(
  tx: Tx,
  input: { examId: string; shift: number; stage: 'PROVISIONAL' | 'FINAL'; entries: KeyEntry[]; reason: string; createdBy: string },
): Promise<{ keyId: string; version: number; runId: string; sheets: number }> {
  await lockExam(tx, input.examId);
  const [last] = await tx
    .select({ version: answerKeys.version })
    .from(answerKeys)
    .where(and(eq(answerKeys.examId, input.examId), eq(answerKeys.shift, input.shift)))
    .orderBy(desc(answerKeys.version))
    .limit(1);
  const version = (last?.version ?? 0) + 1;
  const keyId = uuidv7();
  await tx.insert(answerKeys).values({ id: keyId, examId: input.examId, shift: input.shift, version, stage: input.stage, entries: input.entries, reason: input.reason, createdBy: input.createdBy });
  // A final key closes the shift's objections and judges every paid one, in the same transaction.
  if (input.stage === 'FINAL') await decideObjections(tx, input.examId, input.shift, version, input.entries);

  const sheetIds = (
    await tx
      .select({ sheetId: responses.sheetId })
      .from(responses)
      .where(and(eq(responses.examId, input.examId), eq(responses.shift, input.shift)))
      .orderBy(asc(responses.sheetId))
  ).map((r) => r.sheetId);
  const runId = uuidv7();
  const chunks: string[][] = [];
  for (let i = 0; i < sheetIds.length; i += CHUNK_SIZE) chunks.push(sheetIds.slice(i, i + CHUNK_SIZE));
  await tx.insert(scoringRuns).values({
    id: runId,
    examId: input.examId,
    shift: input.shift,
    keyId,
    keyVersion: version,
    keyStage: input.stage,
    status: 'RUNNING',
    chunkCount: chunks.length,
    sheetCount: sheetIds.length,
  });
  if (chunks.length) {
    await tx.insert(scoringChunks).values(chunks.map((ids, chunkNo) => ({ runId, chunkNo, sheetIds: ids })));
    const jobs: JobInput[] = chunks.map((_, chunkNo) => ({ queue: 'scoring.chunk', examId: input.examId, aggregateId: runId, payload: { runId, chunkNo } }));
    await enqueueJobs(tx, jobs);
  } else {
    await completeRun(tx, runId);
  }
  return { keyId, version, runId, sheets: sheetIds.length };
}

/**
 * Score one chunk. Safe to redeliver: scores are inserted ON CONFLICT DO NOTHING on
 * (run, sheet), and a chunk of a superseded run does nothing.
 */
export async function scoreChunk(svc: ServiceContext, runId: string, chunkNo: number, opts: { crashAfterScores?: boolean } = {}): Promise<string> {
  const db = requireDb(svc);
  const [run] = await db.select().from(scoringRuns).where(eq(scoringRuns.id, runId));
  if (!run || run.status !== 'RUNNING') return 'run-not-running';
  const [chunk] = await db.select().from(scoringChunks).where(and(eq(scoringChunks.runId, runId), eq(scoringChunks.chunkNo, chunkNo)));
  if (!chunk || chunk.doneAt) return 'chunk-done';
  await db.update(scoringChunks).set({ attempts: sql`${scoringChunks.attempts} + 1` }).where(and(eq(scoringChunks.runId, runId), eq(scoringChunks.chunkNo, chunkNo)));
  const [key] = await db.select().from(answerKeys).where(eq(answerKeys.id, run.keyId));
  const entries = key!.entries as KeyEntry[];
  const rows = await db.select().from(responses).where(and(eq(responses.examId, run.examId), inArray(responses.sheetId, chunk.sheetIds)));

  const scores = rows.map((r) => ({ r, s: scoreSheet(r.answers, entries) }));
  return db.transaction(async (tx) => {
    await tx
      .insert(sheetScores)
      .values(
        scores.map(({ r, s }) => ({
          examId: run.examId,
          runId,
          sheetId: r.sheetId,
          candidateId: r.candidateId,
          quarters: s.quarters,
          correct: s.correct,
          wrong: s.wrong,
          blank: s.blank,
          invalid: s.invalid,
          dropped: s.dropped,
          outcome: s.outcome,
        })),
      )
      .onConflictDoNothing();
    if (opts.crashAfterScores) {
      logger.warn({ runId, chunkNo }, 'FAULT: scoring worker crashing before the chunk commits');
      process.exit(137);
    }
    // The run row lock orders chunk completions, so exactly one sees "last chunk done".
    await tx.select({ id: scoringRuns.id }).from(scoringRuns).where(eq(scoringRuns.id, runId)).for('update');
    const marked = await tx
      .update(scoringChunks)
      .set({ doneAt: new Date() })
      .where(and(eq(scoringChunks.runId, runId), eq(scoringChunks.chunkNo, chunkNo), isNull(scoringChunks.doneAt)))
      .returning({ chunkNo: scoringChunks.chunkNo });
    if (!marked.length) return 'chunk-done';
    const [left] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(scoringChunks)
      .where(and(eq(scoringChunks.runId, runId), isNull(scoringChunks.doneAt)));
    if ((left?.n ?? 0) === 0) await completeRun(tx, runId);
    return 'scored';
  });
}

/** Mark the run DONE, retire older runs of the shift, announce it, and renormalise. */
async function completeRun(tx: Tx, runId: string): Promise<void> {
  const [run] = await tx
    .update(scoringRuns)
    .set({ status: 'DONE', completedAt: new Date() })
    .where(and(eq(scoringRuns.id, runId), eq(scoringRuns.status, 'RUNNING')))
    .returning();
  if (!run) return;
  await lockExam(tx, run.examId);
  const [scored] = await tx.select({ n: sql<number>`count(*)::int` }).from(sheetScores).where(eq(sheetScores.runId, runId));
  await tx
    .update(scoringRuns)
    .set({ status: 'SUPERSEDED' })
    .where(and(eq(scoringRuns.examId, run.examId), eq(scoringRuns.shift, run.shift), ne(scoringRuns.id, runId), sql`${scoringRuns.createdAt} <= ${run.createdAt}`));
  await emitEvent(tx, {
    type: 'evaluation.scoring_run_completed',
    examId: run.examId,
    aggregateId: runId,
    payload: { runId, shift: run.shift, keyVersion: run.keyVersion, keyStage: run.keyStage, sheets: scored?.n ?? 0 },
  });
  logger.info({ runId, shift: run.shift, keyVersion: run.keyVersion, sheets: scored?.n }, 'scoring run completed');
  // Durable: the normalisation happens even if this process dies right after the commit.
  await scheduleTask(tx, {
    kind: RENORMALISE_TASK,
    examId: run.examId,
    dueAt: clock.now(run.examId),
    dedupeKey: `renormalise:${runId}`,
    payload: { examId: run.examId, reason: `shift ${run.shift} scored against key v${run.keyVersion} (${run.keyStage.toLowerCase()})` },
  });
}

export const RENORMALISE_TASK = 'evaluation.renormalise';

export interface NormaliseFaults {
  shiftMeanOffset?: Record<number, number>;
}

/**
 * New normalisation version over the latest DONE run of every shift that has sheets.
 * Skipped while any such shift has no completed run yet. The marks file is written to the
 * object store and referenced by checksum (claim check).
 */
export async function renormalise(svc: ServiceContext, examId: string, reason: string, faults: NormaliseFaults = {}): Promise<string | null> {
  return requireDb(svc).transaction((tx) => renormaliseIn(tx, svc, examId, reason, faults));
}

export async function renormaliseIn(tx: Tx, svc: ServiceContext, examId: string, reason: string, faults: NormaliseFaults = {}): Promise<string | null> {
  {
    await lockExam(tx, examId);
    const shifts = (await tx.selectDistinct({ shift: responses.shift }).from(responses).where(eq(responses.examId, examId))).map((r) => r.shift);
    const done = await tx
      .select()
      .from(scoringRuns)
      .where(and(eq(scoringRuns.examId, examId), eq(scoringRuns.status, 'DONE')))
      .orderBy(desc(scoringRuns.createdAt));
    const latest = new Map<number, (typeof done)[number]>();
    for (const r of done) if (!latest.has(r.shift)) latest.set(r.shift, r);
    if (shifts.length === 0 || shifts.some((s) => !latest.has(s))) return null;
    const runs = [...latest.values()].sort((a, b) => a.shift - b.shift);
    const runIds = runs.map((r) => r.id);

    const [prev] = await tx
      .select()
      .from(normalisationVersions)
      .where(eq(normalisationVersions.examId, examId))
      .orderBy(desc(normalisationVersions.versionNo))
      .limit(1);
    if (prev && [...prev.runIds].sort().join() === [...runIds].sort().join() && !faults.shiftMeanOffset) return null;

    const scores = await tx
      .select({ candidateId: sheetScores.candidateId, sheetId: sheetScores.sheetId, quarters: sheetScores.quarters, wrong: sheetScores.wrong, runId: sheetScores.runId })
      .from(sheetScores)
      .where(inArray(sheetScores.runId, runIds));
    const shiftOfRun = new Map(runs.map((r) => [r.id, r.shift]));
    const result = normalise(
      scores.map((s) => ({ candidateId: s.candidateId, shift: shiftOfRun.get(s.runId)!, quarters: s.quarters, wrong: s.wrong })),
      { shiftMeanOffset: faults.shiftMeanOffset },
    );
    const bySheet = new Map(scores.map((s) => [s.candidateId, s]));
    const id = uuidv7();
    const versionNo = (prev?.versionNo ?? 0) + 1;
    const ndjson = result.marks.map((m) => JSON.stringify(m)).join('\n') + '\n';
    const sha = sha256Hex(ndjson);
    const objectKey = `${examId}/normalisation/v${versionNo}-${sha.slice(0, 12)}.ndjson`;
    await svc.storage.put(BUCKETS.exports, objectKey, Buffer.from(ndjson), 'application/x-ndjson');

    const allFinal = runs.every((r) => r.keyStage === 'FINAL');
    const stats = { shifts: result.shifts, overall: result.overall, keys: runs.map((r) => ({ shift: r.shift, keyVersion: r.keyVersion, stage: r.keyStage, runId: r.id })), faults };
    await tx.insert(normalisationVersions).values({ id, examId, versionNo, runIds, allFinal, stats, reason, objectKey, sha256: sha, count: result.marks.length });
    for (let i = 0; i < result.marks.length; i += 2_000) {
      await tx.insert(normalisedMarks).values(
        result.marks.slice(i, i + 2_000).map((m) => {
          const s = bySheet.get(m.candidateId)!;
          return { normId: id, candidateId: m.candidateId, shift: m.shift, runId: s.runId, sheetId: s.sheetId, raw: m.raw, normalised: m.normalised };
        }),
      );
    }
    await emitEvent(tx, {
      type: 'evaluation.normalisation_computed',
      examId,
      aggregateId: id,
      payload: { versionId: id, versionNo, runIds, objectKey, sha256: sha, count: result.marks.length, allFinal, reason },
    });
    logger.info({ examId, versionNo, allFinal, count: result.marks.length }, 'normalisation computed');
    return id;
  }
}
