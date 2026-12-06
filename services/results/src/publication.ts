import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { BUCKETS, type ServiceContext, type Tx, clock, emitEvent, requireDb, scheduleTask, sha256Hex } from '@ph/common';
import { rankMarks } from './domain/rank.ts';
import { completedRuns, meritEntries, normVersions, resultCandidates, revisions, shiftClosures } from './db/schema.ts';

export const PUBLISH_TASK = 'results.publish';

export function dobHash(examId: string, roll: string, dob: string): string {
  return createHash('sha256').update(`${examId}|${roll}|${dob}`).digest('hex');
}

export interface NormLine {
  candidateId: string;
  shift: number;
  raw: string;
  normalised: string;
  /** Absent in files written before the tie-break was carried; treated as 0. */
  wrong?: number;
}

export interface Person {
  rollNumber: string;
  name: string;
  dob: string;
}

/**
 * Rank a normalisation file and render the published document per candidate. A pure function
 * of its inputs: staging uses it, and so does rebuilding the merit list from history, which
 * must reproduce the published bytes (and so the content hash) exactly.
 */
export function renderRevision(
  examId: string,
  lines: NormLine[],
  people: Map<string, Person>,
  meta: { revNo: number; publishAt: string; reason: string; normVersionNo: number },
) {
  const ranked = rankMarks(lines.map((l) => {
    const p = people.get(l.candidateId)!;
    return { ...l, wrong: l.wrong ?? 0, dob: p.dob, rollNumber: p.rollNumber };
  }));
  // The published document per candidate. The lookup service serves exactly these lines.
  const docs = [...ranked]
    .sort((a, b) => (a.rollNumber < b.rollNumber ? -1 : 1))
    .map((r) => {
      const p = people.get(r.candidateId)!;
      return { rollNumber: r.rollNumber, dobHash: dobHash(examId, r.rollNumber, p.dob), name: p.name, shift: r.shift, raw: r.raw, normalised: r.normalised, wrong: r.wrong, rank: r.rank, of: ranked.length, revNo: meta.revNo, publishAt: meta.publishAt, reason: meta.reason, normVersionNo: meta.normVersionNo };
    });
  const ndjson = docs.map((d) => JSON.stringify(d)).join('\n') + '\n';
  return { ranked, ndjson, contentHash: sha256Hex(ndjson), count: docs.length };
}

export async function insertMerit(tx: Tx, examId: string, revNo: number, ranked: ReturnType<typeof renderRevision>['ranked']): Promise<void> {
  for (let i = 0; i < ranked.length; i += 2_000) {
    await tx.insert(meritEntries).values(
      ranked.slice(i, i + 2_000).map((r) => ({ examId, revNo, candidateId: r.candidateId, rollNumber: r.rollNumber, shift: r.shift, raw: r.raw, normalised: r.normalised, rank: r.rank })),
    );
  }
}

export interface GateReport {
  ok: boolean;
  failures: string[];
  normVersionNo: number | null;
  shifts: { shift: number; keyStage: string | null; scored: number | null; accepted: number | null }[];
}

interface GateInputs {
  report: GateReport;
  norm?: typeof normVersions.$inferSelect;
  lines?: NormLine[];
}

/**
 * Invariant 6: a result is published only when every sheet has been scored against the
 * final key. Every condition is checked against facts this service recorded from events
 * and against the normalisation file itself (checksum, count); any failure stops it.
 */
export async function checkGate(tx: Tx, svc: ServiceContext, examId: string): Promise<GateInputs> {
  const failures: string[] = [];
  const [norm] = await tx.select().from(normVersions).where(eq(normVersions.examId, examId)).orderBy(desc(normVersions.versionNo)).limit(1);
  const closures = await tx.select().from(shiftClosures).where(eq(shiftClosures.examId, examId));
  const runs = norm ? await tx.select().from(completedRuns).where(and(eq(completedRuns.examId, examId), inArray(completedRuns.runId, norm.runIds))) : [];
  const shifts = [1, 2, 3].map((shift) => {
    const run = runs.find((r) => r.shift === shift);
    const closure = closures.find((c) => c.shift === shift);
    return { shift, keyStage: run?.keyStage ?? null, scored: run?.sheets ?? null, accepted: closure?.acceptedCount ?? null };
  });
  if (!norm) failures.push('No normalisation has been computed yet');
  else if (!norm.allFinal) failures.push(`Normalisation v${norm.versionNo} still uses a provisional key`);
  for (const s of shifts) {
    if (s.accepted === null) failures.push(`Shift ${s.shift} is not closed by scanning`);
    if (s.keyStage !== 'FINAL') failures.push(`Shift ${s.shift} has no completed run against a FINAL key in the latest normalisation`);
    if (s.accepted !== null && s.scored !== null && s.accepted !== s.scored) failures.push(`Shift ${s.shift}: ${s.scored} sheets scored but ${s.accepted} accepted`);
  }
  let lines: NormLine[] | undefined;
  if (norm && failures.length === 0) {
    const file = await svc.storage.getBytes(BUCKETS.exports, norm.objectKey);
    if (sha256Hex(file) !== norm.sha256) failures.push('Normalisation file does not match its checksum');
    lines = file.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as NormLine);
    if (lines.length !== norm.count) failures.push(`Normalisation file has ${lines.length} marks, expected ${norm.count}`);
  }
  return { report: { ok: failures.length === 0, failures, normVersionNo: norm?.versionNo ?? null, shifts }, norm, lines };
}

export async function stageRevision(
  svc: ServiceContext,
  examId: string,
  input: { publishAt: Date; reason: string; createdBy: string; minLeadMs: number },
): Promise<{ ok: true; revNo: number; count: number; contentHash: string; publishAt: string } | { ok: false; gate: GateReport }> {
  return requireDb(svc).transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(727500, hashtext(${examId}))`);
    const { report, norm, lines } = await checkGate(tx, svc, examId);
    if (input.publishAt.getTime() < clock.nowMs(examId) + input.minLeadMs) {
      report.ok = false;
      report.failures.push(`Publish time must be at least ${Math.round(input.minLeadMs / 1000)} s from now (exam clock)`);
    }
    const people = await tx.select().from(resultCandidates).where(eq(resultCandidates.examId, examId));
    const byId = new Map(people.map((p) => [p.candidateId, p]));
    const unknown = (lines ?? []).filter((l) => !byId.has(l.candidateId));
    if (unknown.length) report.failures.push(`${unknown.length} marked candidates have no application on record`);
    if (report.failures.length || !norm || !lines) return { ok: false as const, gate: { ...report, ok: false } };

    const [last] = await tx.select({ revNo: revisions.revNo }).from(revisions).where(eq(revisions.examId, examId)).orderBy(desc(revisions.revNo)).limit(1);
    const revNo = (last?.revNo ?? 0) + 1;
    const publishAt = input.publishAt.toISOString();
    const { ranked, ndjson, contentHash, count } = renderRevision(examId, lines, byId, { revNo, publishAt, reason: input.reason, normVersionNo: norm.versionNo });
    const objectKey = `${examId}/results/rev${revNo}-${contentHash.slice(0, 12)}.ndjson`;
    await svc.storage.put(BUCKETS.exports, objectKey, Buffer.from(ndjson), 'application/x-ndjson');

    await tx.insert(revisions).values({ examId, revNo, normVersionId: norm.id, normVersionNo: norm.versionNo, status: 'STAGED', publishAt: input.publishAt, reason: input.reason, contentHash, objectKey, count, createdBy: input.createdBy });
    await insertMerit(tx, examId, revNo, ranked);
    await emitEvent(tx, {
      type: 'results.revision_staged',
      examId,
      aggregateId: String(revNo),
      payload: { revNo, publishAt, objectKey, sha256: contentHash, count, reason: input.reason },
    });
    await scheduleTask(tx, { kind: PUBLISH_TASK, examId, dueAt: input.publishAt, dedupeKey: `publish:${examId}:${revNo}`, payload: { examId, revNo } });
    return { ok: true as const, revNo, count, contentHash, publishAt };
  });
}

/** At publish time: mark the revision PUBLISHED and announce it (notifications follow). */
export async function markPublished(tx: Tx, examId: string, revNo: number): Promise<void> {
  const [rev] = await tx
    .update(revisions)
    .set({ status: 'PUBLISHED', publishedAt: new Date() })
    .where(and(eq(revisions.examId, examId), eq(revisions.revNo, revNo), eq(revisions.status, 'STAGED')))
    .returning();
  if (!rev) return;
  await emitEvent(tx, {
    type: 'results.revision_published',
    examId,
    aggregateId: String(revNo),
    payload: { revNo, publishAt: rev.publishAt.toISOString(), count: rev.count },
  });
}
