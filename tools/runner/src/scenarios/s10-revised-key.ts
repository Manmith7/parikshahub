import { HubClient, prepareSheet } from '@ph/sim-scanning-hub';
import type { Option } from '@ph/omr';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import {
  type RosterRow,
  allocatedExam,
  candidateMarks,
  hubToken,
  markAttendance,
  randomKey,
  scaledApplicants,
  scanRoster,
  scanSummary,
  sheetIdOf,
} from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface Summary {
  totalResponses: number;
  responses: Record<string, number>;
  normalisation: { versionNo: number; allFinal: boolean; runIds: string[]; stats: { shifts: Record<string, { mean: string; sd: string }> } } | null;
}
interface Run {
  id: string;
  shift: number;
  keyVersion: number;
  keyStage: string;
  status: string;
  sheetCount: number;
  scored: number;
}
interface Explanation {
  shift: number;
  current: { raw: string; normalised: string; keyVersion: number; normalisationVersion: number };
  previous: { raw: string; normalised: string; keyVersion: number } | null;
  rawChange: string | null;
  normalisedChange: string | null;
  questions: { question: number; marksBefore: string; marksAfter: string; why: string }[];
  provenance: { sheetId: string; imageSha256: string } | null;
}

/** The runner's own scoring, written independently of the evaluation service (+4/−1/0 quarters). */
export function oracleQuarters(marks: readonly (readonly Option[])[], key: string, dropped: readonly number[] = []): number {
  let q = 0;
  marks.forEach((m, i) => {
    if (dropped.includes(i + 1)) q += 4;
    else if (m.length === 1) q += m[0] === key[i] ? 4 : -1;
  });
  return q;
}

/**
 * Scenario 10: after the provisional key, the revised (final) key for shift 2 changes the
 * answers to 3 questions and drops 1. Every shift-2 sheet is rescored, normalisation is
 * recomputed across shifts, and a candidate can see question by question why their marks
 * changed.
 */
export const s10: Scenario = {
  id: '10',
  title: 'Revised key changes 3 answers and drops 1: shift rescored, normalisation recomputed, changes explained',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const n = scaledApplicants();
    const { eligible } = await allocatedExam(sys, examId, random, n);
    const roster = await scanRoster(sys, examId, eligible);
    await markAttendance(sys, examId, roster);

    const truth: Record<number, string> = { 1: randomKey(random), 2: randomKey(random), 3: randomKey(random) };
    const marks = new Map<string, Option[][]>();
    for (const s of [1, 2, 3]) {
      for (const [roll, m] of candidateMarks(random, truth[s]!, roster.filter((r) => r.shift === s).map((r) => r.rollNumber))) marks.set(roll, m);
    }
    const rowBySheet = new Map<string, RosterRow>(roster.map((r) => [sheetIdOf(r), r]));

    // Every district hub uploads its sheets (all three shifts) as one batch.
    const started = Date.now();
    const districts = [...new Set(roster.map((r) => r.district))].sort();
    let next = 0;
    const hubWorker = async () => {
      while (next < districts.length) {
        const d = districts[next++]!;
        const hub = Number(d.slice(1));
        const client = new HubClient({ baseUrl: sys.gateway, token: await hubToken(sys, hub) });
        const sheets = roster
          .filter((r) => r.district === d)
          .map((r) => prepareSheet({ sheetId: sheetIdOf(r), rollNumber: r.rollNumber, centreId: r.centreId, shift: r.shift, marks: marks.get(r.rollNumber)! }));
        const batchId = `H${d.slice(1)}-${examId}`;
        await client.upload(examId, batchId, sheets);
        const done = await client.complete(examId, batchId);
        invariant(done.status === 200, `hub ${hub} batch incomplete: ${JSON.stringify(done.body).slice(0, 200)}`);
      }
    };
    await Promise.all(Array.from({ length: 6 }, hubWorker));
    await waitFor('every sheet accepted', async () => (await scanSummary(sys, examId)).byStatus.ACCEPTED === eligible, { timeoutMs: 600_000, intervalMs: 1_000 });
    const getSummary = async () => expectStatus(await sys.api<Summary>('GET', `/api/evaluation/admin/exams/${examId}/evaluation/summary`, { token: admin }), 200);
    await waitFor('evaluation has every accepted sheet', async () => (await getSummary()).totalResponses === eligible, { timeoutMs: 300_000, intervalMs: 1_000 });
    log('all sheets uploaded, read and accepted', { sheets: eligible, seconds: Math.round((Date.now() - started) / 1000) });

    const publish = async (shift: number, stage: 'PROVISIONAL' | 'FINAL', answers: string, reason: string, dropped: number[] = []) =>
      expectStatus(
        await sys.api<{ runId: string; version: number; sheets: number }>('POST', `/api/evaluation/admin/exams/${examId}/keys`, {
          token: admin,
          body: { shift, stage, answers, dropped, reason },
        }),
        201,
      );
    for (const s of [1, 2, 3]) await publish(s, 'PROVISIONAL', truth[s]!, 'Provisional key');
    const v1 = await waitFor('provisional normalisation', async () => {
      const s = await getSummary();
      return s.normalisation && s.normalisation.runIds.length === 3 ? s.normalisation : undefined;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });
    log('provisional results normalised', { version: v1.versionNo, shifts: v1.stats.shifts });

    // The revised key for shift 2: three answers changed, question 40 dropped.
    const changed = [10, 20, 30];
    const revised = [...truth[2]!].map((a, i) => (changed.includes(i + 1) ? 'ABCD'[('ABCD'.indexOf(a) + 1) % 4]! : a)).join('');
    const finalRun2 = await publish(2, 'FINAL', revised, 'Final key: Q10, Q20, Q30 corrected after objections; Q40 dropped (ambiguous)', [40]);
    await publish(1, 'FINAL', truth[1]!, 'Final key: unchanged');
    await publish(3, 'FINAL', truth[3]!, 'Final key: unchanged');
    const v2 = await waitFor('final normalisation', async () => {
      const s = await getSummary();
      return s.normalisation?.allFinal ? s.normalisation : undefined;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });
    log('final results normalised', { version: v2.versionNo, shifts: v2.stats.shifts });
    invariant(v2.runIds.includes(finalRun2.runId), 'final normalisation does not use the revised shift-2 run');

    // Every shift-2 sheet rescored against the revised key, and the old run retired.
    const runs = expectStatus(await sys.api<Run[]>('GET', `/api/evaluation/admin/exams/${examId}/scoring/runs`, { token: admin }), 200);
    const r2 = runs.find((r) => r.id === finalRun2.runId)!;
    const shift2Count = roster.filter((r) => r.shift === 2).length;
    invariant(r2.status === 'DONE' && r2.scored === shift2Count, `revised run ${r2.status}, scored ${r2.scored} of ${shift2Count}`);
    invariant(runs.filter((r) => r.shift === 2 && r.id !== r2.id).every((r) => r.status === 'SUPERSEDED'), 'older shift-2 runs are not superseded');

    // Scores equal an independent recomputation for every sheet.
    const scores = expectStatus(
      await sys.api<{ sheetId: string; candidateId: string; quarters: number }[]>('GET', `/api/evaluation/admin/exams/${examId}/scoring/runs/${r2.id}/scores`, { token: admin, timeoutMs: 60_000 }),
      200,
    );
    for (const s of scores) {
      const row = rowBySheet.get(s.sheetId)!;
      const expected = oracleQuarters(marks.get(row.rollNumber)!, revised, [40]);
      invariant(s.quarters === expected, `sheet ${s.sheetId}: scored ${s.quarters / 4}, expected ${expected / 4}`);
    }
    log('every shift-2 sheet matches an independent recompute', { sheets: scores.length });

    // A candidate who answered Q10 with the revised answer sees exactly why their marks rose.
    const pickAt = (pred: (m: Option[][]) => boolean) => scores.find((s) => pred(marks.get(rowBySheet.get(s.sheetId)!.rollNumber)!));
    const gainer = pickAt((m) => m[9]?.length === 1 && m[9][0] === revised[9] && !(m[39]?.length === 1 && m[39][0] === truth[2]![39]));
    invariant(gainer, 'no candidate answered Q10 with the revised answer');
    const ex = expectStatus(await sys.api<Explanation>('GET', `/api/evaluation/admin/exams/${examId}/candidates/${gainer.candidateId}/marks`, { token: admin }), 200);
    const q10 = ex.questions.find((q) => q.question === 10);
    const q40 = ex.questions.find((q) => q.question === 40);
    invariant(q10 && q10.marksBefore === '-0.25' && q10.marksAfter === '1.00', `Q10 explanation wrong: ${JSON.stringify(q10)}`);
    invariant(q40 && q40.marksAfter === '1.00' && /dropped/i.test(q40.why), `Q40 explanation wrong: ${JSON.stringify(q40)}`);
    invariant(ex.questions.length === 4, `expected 4 changed questions, got ${ex.questions.length}`);
    const explained = ex.questions.reduce((a, q) => a + Number(q.marksAfter) - Number(q.marksBefore), 0);
    invariant(Math.abs(explained - Number(ex.rawChange)) < 1e-9, `explained ${explained} ≠ raw change ${ex.rawChange}`);
    log('marks change explained', { candidate: gainer.candidateId, rawChange: ex.rawChange, normalisedChange: ex.normalisedChange, questions: ex.questions.map((q) => `Q${q.question}: ${q.marksBefore} → ${q.marksAfter}`) });

    // A shift-1 candidate: same key, same raw marks; any change is normalisation only.
    const shift1 = roster.find((r) => r.shift === 1)!;
    const s1Scores = expectStatus(
      await sys.api<{ sheetId: string; candidateId: string }[]>('GET', `/api/evaluation/admin/exams/${examId}/scoring/runs/${runs.find((r) => r.shift === 1 && r.keyStage === 'FINAL')!.id}/scores`, { token: admin, timeoutMs: 60_000 }),
      200,
    );
    const c1 = s1Scores.find((s) => s.sheetId === sheetIdOf(shift1))!;
    const ex1 = expectStatus(await sys.api<Explanation>('GET', `/api/evaluation/admin/exams/${examId}/candidates/${c1.candidateId}/marks`, { token: admin }), 200);
    invariant(ex1.questions.length === 0 && Number(ex1.rawChange) === 0, `shift-1 candidate's raw marks changed: ${JSON.stringify(ex1.questions)}`);
  },
};
