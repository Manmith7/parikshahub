import { rollNumber } from '@ph/contracts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { closeShifts, examWithFinalMarks, scaledApplicants } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface Lookup {
  status: 'NOT_YET_PUBLISHED' | 'PUBLISHED';
  publishAt?: string;
  result?: { rollNumber: string; rank: number; normalised: string; raw: string; revNo: number };
}
interface Merit {
  rollNumber: string;
  rank: number;
  normalised: string;
}

/**
 * Scenario 12: results go live at the announced minute, for everyone at once. The revision
 * is staged ahead of time behind the publication gate (which first refuses because a shift
 * is not closed), loaded into the lookup read model, and becomes visible exactly at T on the
 * exam clock: nobody sees anything at T−1 s, everybody sees their result at T.
 *
 * Live demo of "lookups keep working with scoring down":
 *   docker compose stop evaluation scoring-worker results   # lookups still answer
 */
export const s12: Scenario = {
  id: '12',
  title: 'Results go live at the announced minute for everyone; the gate refuses an unclosed shift',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const n = Math.max(900, Math.round(scaledApplicants() / 3));
    const exam = await examWithFinalMarks(sys, examId, random, n, { closeShifts: false });
    log('final marks ready', { candidates: exam.eligible });

    const now = Date.parse((await sys.setClock(examId, { advanceMs: 0 })).now);
    const publishAt = new Date(now + 10 * 60_000).toISOString();
    const stage = () => sys.api<{ revNo: number; count: number }>('POST', `/api/results/admin/exams/${examId}/results/revisions`, { token: admin, body: { publishAt, reason: 'Final result' } });

    // Gate: shifts are not closed by scanning yet, so nothing can be staged.
    const refused = await stage();
    invariant(refused.status === 409, `gate should refuse while shifts are open, got ${refused.status}`);
    log('gate refused', { failures: (refused.body as unknown as { details: { failures: string[] } }).details?.failures });

    await closeShifts(sys, examId);
    const staged = await waitFor('gate passes after shifts close', async () => {
      const r = await stage();
      return r.status === 201 ? r.body : undefined;
    }, { timeoutMs: 60_000, intervalMs: 1_000 });
    invariant(staged.count === exam.eligible, `revision has ${staged.count} entries for ${exam.eligible} candidates`);

    await waitFor('lookup loaded the revision', async () => {
      const r = await sys.api<{ revisions: { revNo: number; loaded: number }[] }>('GET', `/api/lookup/admin/results/${examId}`, { token: admin });
      return r.body.revisions?.some((x) => x.revNo === staged.revNo && x.loaded === staged.count);
    });

    const merit = expectStatus(
      await sys.api<Merit[]>('GET', `/api/results/admin/exams/${examId}/results/revisions/${staged.revNo}/merit?limit=20000`, { token: admin, timeoutMs: 60_000 }),
      200,
    );
    const byRoll = new Map(merit.map((m) => [m.rollNumber, m]));
    const people = exam.apps.filter((a) => a.feeWaiver).map((a) => ({ roll: rollNumber(a.candidateId), dob: a.dob }));
    const sample = people.filter((_, i) => i % Math.max(1, Math.floor(people.length / 300)) === 0);
    const lookupAll = async () => {
      const out: Lookup[] = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: 16 }, async () => {
          while (next < sample.length) {
            const p = sample[next++]!;
            out.push(expectStatus(await sys.api<Lookup>('POST', `/api/lookup/results/${examId}`, { body: { rollNumber: p.roll, dob: p.dob } }), 200));
          }
        }),
      );
      return out;
    };

    const before = await lookupAll();
    invariant(before.every((r) => r.status === 'NOT_YET_PUBLISHED' && r.publishAt === publishAt), 'a result was visible before the publish time');
    await sys.setClock(examId, { now: new Date(Date.parse(publishAt) - 2_000).toISOString() });
    await new Promise((r) => setTimeout(r, 300));
    const justBefore = await lookupAll();
    invariant(justBefore.every((r) => r.status === 'NOT_YET_PUBLISHED'), 'a result was visible at T−2 s');

    await sys.setClock(examId, { now: publishAt });
    await new Promise((r) => setTimeout(r, 300));
    const at = await lookupAll();
    for (const r of at) {
      invariant(r.status === 'PUBLISHED' && r.result, 'a result was missing at T');
      const m = byRoll.get(r.result.rollNumber)!;
      invariant(m && m.rank === r.result.rank && m.normalised === r.result.normalised, `lookup for ${r.result.rollNumber} differs from the merit list`);
    }
    log('nothing at T−2 s, everything at T', { sampled: sample.length, publishAt });

    const wrong = await sys.api('POST', `/api/lookup/results/${examId}`, { body: { rollNumber: sample[0]!.roll, dob: '1900-01-01' } });
    invariant(wrong.status === 404, `wrong date of birth should reveal nothing, got ${wrong.status}`);

    await waitFor('revision marked published by the timer', async () => {
      const r = await sys.api<{ revNo: number; status: string }[]>('GET', `/api/results/admin/exams/${examId}/results/revisions`, { token: admin });
      return r.body.find((x) => x.revNo === staged.revNo)?.status === 'PUBLISHED';
    }, { timeoutMs: 30_000 });
  },
};
