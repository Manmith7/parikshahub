import { checkerDb } from '../checker.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { evaluationSummary, examWithFinalMarks, scaledApplicants, sheetIdOf } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';
import { oracleQuarters } from './s10-revised-key.ts';

interface Run {
  id: string;
  shift: number;
  status: string;
  scored: number;
}

/**
 * Scenario 11: a scoring worker crashes halfway through re-scoring a shift (a corrected
 * final key). The worker dies after computing its chunk's scores but before committing them;
 * its message was never acknowledged, so the broker hands the chunk to another worker (the
 * dead container restarts on its own). The run finishes with every sheet scored exactly once,
 * every score equal to an independent recomputation, and normalisation recomputed from it.
 */
export const s11: Scenario = {
  id: '11',
  title: 'A scoring worker crashes halfway through re-scoring: the run finishes, each sheet scored once and correctly',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const exam = await examWithFinalMarks(sys, examId, random, scaledApplicants());
    const shift = 1;
    const rows = exam.roster.filter((r) => r.shift === shift);
    const chunks = Math.ceil(rows.length / 1_000);
    const crashOnChunk = Math.floor(chunks / 2);
    log('final marks ready; re-scoring shift 1 with a worker crash', { sheets: rows.length, chunks, crashOnChunk });

    const dropped = [7];
    const started = Date.now();
    const pub = expectStatus(
      await sys.api<{ runId: string; sheets: number }>('POST', `/api/evaluation/admin/exams/${examId}/keys`, {
        token: admin,
        body: { shift, stage: 'FINAL', answers: exam.truth[shift], dropped, reason: 'Final key v2: Q7 dropped after objections', fault: { crashOnChunk } },
      }),
      201,
    );
    const run = await waitFor(
      're-scoring run finished',
      async () => {
        const runs = expectStatus(await sys.api<Run[]>('GET', `/api/evaluation/admin/exams/${examId}/scoring/runs`, { token: admin }), 200);
        const r = runs.find((x) => x.id === pub.runId);
        return r?.status === 'DONE' ? r : undefined;
      },
      { timeoutMs: 600_000, intervalMs: 1_000 },
    );
    const seconds = Math.round((Date.now() - started) / 1000);

    // The fault really fired: the chunk was started more than once.
    const attempts = await checkerDb('evaluation').query<{ chunk_no: number; attempts: number }>(`select chunk_no, attempts from scoring_chunks where run_id = $1 order by chunk_no`, [pub.runId]);
    const crashed = attempts.rows.find((c) => c.chunk_no === crashOnChunk);
    invariant(crashed && crashed.attempts >= 2, `chunk ${crashOnChunk} was started ${crashed?.attempts ?? 0} times; the worker crash did not happen`);

    // Exactly once, and correct.
    const scores = expectStatus(
      await sys.api<{ sheetId: string; quarters: number }[]>('GET', `/api/evaluation/admin/exams/${examId}/scoring/runs/${pub.runId}/scores`, { token: admin, timeoutMs: 60_000 }),
      200,
    );
    invariant(run.scored === rows.length && scores.length === rows.length, `${scores.length} scores for ${rows.length} sheets`);
    invariant(new Set(scores.map((s) => s.sheetId)).size === scores.length, 'a sheet was scored twice in the run');
    const bySheet = new Map(rows.map((r) => [sheetIdOf(r), r]));
    let wrong = 0;
    for (const s of scores) {
      const r = bySheet.get(s.sheetId);
      invariant(r, `score for unknown sheet ${s.sheetId}`);
      if (s.quarters !== oracleQuarters(exam.marks.get(r.rollNumber)!, exam.truth[shift]!, dropped)) wrong++;
    }
    invariant(wrong === 0, `${wrong} sheets were scored differently from the independent recomputation`);

    await waitFor('normalisation recomputed from the new run', async () => (await evaluationSummary(sys, examId)).normalisation?.runIds.includes(pub.runId), { timeoutMs: 120_000, intervalMs: 1_000 });
    log('worker crashed mid-run; run finished with every sheet scored once and correctly', { seconds, chunkAttempts: attempts.rows });
  },
};
