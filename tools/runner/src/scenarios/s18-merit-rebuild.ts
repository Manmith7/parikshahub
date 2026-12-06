import { rollNumber } from '@ph/contracts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { examWithFinalMarks, scaledApplicants } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface Merit {
  candidateId: string;
  rollNumber: string;
  shift: number;
  raw: string;
  normalised: string;
  rank: number;
}
interface Revision {
  revNo: number;
  status: string;
  contentHash: string;
  count: number;
}
interface Rebuilt {
  ok: boolean;
  revisions: { revNo: number; publishedHash: string; rebuiltHash: string; matches: boolean; count: number }[];
}

const key = (m: Merit) => `${m.candidateId}|${m.rollNumber}|${m.shift}|${m.raw}|${m.normalised}|${m.rank}`;

/**
 * Scenario 18: after publication the merit list is deleted. It is rebuilt from the results
 * service's own history (the events it consumed, kept in its inbox, and the checksummed
 * normalisation files they point to), never from the table that was lost. The rebuilt list
 * matches the published one row for row, and the rendered result file matches the published
 * content hash. Result lookups keep working throughout (they never used the merit table).
 */
export const s18: Scenario = {
  id: '18',
  title: 'The merit list is deleted and rebuilt from history; it matches the published one exactly',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const n = Math.max(900, Math.round(scaledApplicants() / 3));
    const exam = await examWithFinalMarks(sys, examId, random, n);

    // Publish a revision (the exam clock is moved past the announced minute).
    const now = Date.parse((await sys.setClock(examId, { advanceMs: 0 })).now);
    const staged = expectStatus(
      await sys.api<{ revNo: number; count: number; contentHash: string }>('POST', `/api/results/admin/exams/${examId}/results/revisions`, {
        token: admin,
        body: { publishAt: new Date(now + 5 * 60_000).toISOString(), reason: 'Final result' },
      }),
      201,
    );
    await sys.setClock(examId, { advanceMs: 6 * 60_000 });
    await waitFor('revision published', async () => {
      const r = await sys.api<Revision[]>('GET', `/api/results/admin/exams/${examId}/results/revisions`, { token: admin });
      return r.body.find((x) => x.revNo === staged.revNo)?.status === 'PUBLISHED';
    }, { timeoutMs: 60_000 });

    const meritUrl = `/api/results/admin/exams/${examId}/results/revisions/${staged.revNo}/merit?limit=20000`;
    const readMerit = async () => expectStatus(await sys.api<Merit[]>('GET', meritUrl, { token: admin, timeoutMs: 60_000 }), 200);
    const published = await readMerit();
    invariant(published.length === exam.eligible, `published merit list has ${published.length} of ${exam.eligible}`);
    log('result published', { revNo: staged.revNo, candidates: published.length, contentHash: staged.contentHash.slice(0, 16) });

    // Disaster: the merit list is gone.
    const deleted = expectStatus(await sys.api<{ deleted: number }>('DELETE', `/api/results/admin/exams/${examId}/results/merit`, { token: admin }), 200);
    invariant(deleted.deleted === published.length, `deleted ${deleted.deleted} rows`);
    invariant((await readMerit()).length === 0, 'merit list still there after the delete');

    // Candidates are unaffected: lookups are served from the read model.
    const sample = exam.apps.filter((a) => a.feeWaiver).slice(0, 25);
    for (const a of sample) {
      const r = await sys.api<{ status: string; result?: { rank: number } }>('POST', `/api/lookup/results/${examId}`, { body: { rollNumber: rollNumber(a.candidateId), dob: a.dob } });
      invariant(r.status === 200 && r.body.status === 'PUBLISHED', `lookup failed while the merit list was gone: ${r.status}`);
    }

    // Rebuild from history.
    const started = Date.now();
    const rebuilt = expectStatus(await sys.api<Rebuilt>('POST', `/api/results/admin/exams/${examId}/results/merit/rebuild`, { token: admin, timeoutMs: 120_000 }), 200);
    const rev = rebuilt.revisions.find((r) => r.revNo === staged.revNo)!;
    invariant(rebuilt.ok && rev.matches, `rebuilt revision does not match: ${JSON.stringify(rev)}`);
    invariant(rev.rebuiltHash === staged.contentHash, 'rebuilt content hash differs from the one published');

    // Row for row, judged by the runner against what it read before the delete.
    const again = await readMerit();
    const before = new Set(published.map(key));
    const after = new Set(again.map(key));
    const lost = [...before].filter((k) => !after.has(k));
    const extra = [...after].filter((k) => !before.has(k));
    invariant(again.length === published.length && lost.length === 0 && extra.length === 0, `rebuilt list differs: ${lost.length} missing, ${extra.length} unexpected`);

    // And a second rebuild changes nothing (idempotent).
    const twice = expectStatus(await sys.api<Rebuilt>('POST', `/api/results/admin/exams/${examId}/results/merit/rebuild`, { token: admin, timeoutMs: 120_000 }), 200);
    invariant(twice.ok && (await readMerit()).length === published.length, 'second rebuild disturbed the list');

    log('merit list rebuilt from history; identical to the published one', {
      rows: again.length,
      contentHash: rev.rebuiltHash.slice(0, 16),
      rebuildMs: Date.now() - started,
      lookupsDuringOutage: sample.length,
    });
  },
};
