import { HubClient, prepareSheet } from '@ph/sim-scanning-hub';
import type { Scenario } from '../scenario.ts';
import {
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

/**
 * Scenario 7: a hub's upload breaks halfway (one transfer is cut off mid-body), then the hub
 * resumes from the server's missing list. Another hub machine uploads the same batch again,
 * under the same batch id and under a new one. Every sheet in every manifest must be stored
 * and accepted exactly once, and the duplicates must be counted, not stored.
 */
export const s07: Scenario = {
  id: '7',
  title: 'Hub upload breaks halfway and resumes; the same batch is uploaded twice',
  async run({ sys, random, examId, log }) {
    const n = scaledApplicants();
    const { eligible } = await allocatedExam(sys, examId, random, n);
    const shift1 = await scanRoster(sys, examId, eligible, 1);
    const hubs = [1, 2, 3];
    const rows = shift1.filter((r) => hubs.some((h) => r.district === `D${String(h).padStart(2, '0')}`));
    await markAttendance(sys, examId, rows);

    const truth = randomKey(random);
    const marks = candidateMarks(random, truth, rows.map((r) => r.rollNumber));
    const sheetsFor = (district: string) =>
      rows
        .filter((r) => r.district === district)
        .map((r) => prepareSheet({ sheetId: sheetIdOf(r), rollNumber: r.rollNumber, centreId: r.centreId, shift: r.shift, marks: marks.get(r.rollNumber)! }));
    const client = async (hub: number) => new HubClient({ baseUrl: sys.gateway, token: await hubToken(sys, hub) });

    // Hub 1: the connection drops halfway, one sheet arrives cut off.
    const h1 = await client(1);
    const s1 = sheetsFor('D01');
    const b1 = `H01-${examId}-S1`;
    const half = Math.floor(s1.length / 2);
    const first = await h1.upload(examId, b1, s1, { abortAfter: 0.5, truncateIndex: half - 1 });
    invariant(first.aborted && first.rejected === 1, `expected an aborted upload with 1 cut-off transfer: ${JSON.stringify(first)}`);
    const early = await h1.complete(examId, b1);
    invariant(early.status === 409, `completing a half-uploaded batch should be refused, got ${early.status}`);
    const st = await h1.status(examId, b1);
    invariant(st.missing.length === s1.length - half + 1, `missing list has ${st.missing.length}, expected ${s1.length - half + 1}`);
    const resumed = await h1.resume(examId, b1, s1);
    invariant(resumed.completed, 'resumed batch could not be completed');
    log('hub 1 broke halfway and resumed', { sheets: s1.length, sentBeforeBreak: first.sent, resent: resumed.resent });

    // Hub 2: normal upload, then a second machine sends the same batch again, twice.
    const s2 = sheetsFor('D02');
    const b2 = `H02-${examId}-S1`;
    const h2 = await client(2);
    await h2.upload(examId, b2, s2);
    invariant((await h2.complete(examId, b2)).status === 200, 'hub 2 batch did not complete');
    const h2b = await client(2);
    const sameId = await h2b.upload(examId, b2, s2);
    const newId = await h2b.upload(examId, `${b2}-resend`, s2);
    invariant((await h2b.complete(examId, `${b2}-resend`)).status === 200, 'resent batch did not complete');
    invariant(sameId.duplicates === s2.length && newId.duplicates === s2.length, `duplicates not recognised: ${JSON.stringify({ sameId, newId })}`);
    log('hub 2 batch uploaded three times', { sheets: s2.length, duplicates: sameId.duplicates + newId.duplicates });

    // Hub 3: clean upload.
    const s3 = sheetsFor('D03');
    const h3 = await client(3);
    await h3.upload(examId, `H03-${examId}-S1`, s3);
    invariant((await h3.complete(examId, `H03-${examId}-S1`)).status === 200, 'hub 3 batch did not complete');

    const total = s1.length + s2.length + s3.length;
    const summary = await waitFor('every sheet read and accepted', async () => {
      const s = await scanSummary(sys, examId);
      return s.byStatus.ACCEPTED === total ? s : undefined;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });
    invariant(summary.sheets === total, `${summary.sheets} sheet rows for ${total} physical sheets`);
    invariant(summary.duplicateUploads >= 2 * s2.length, `duplicate counter ${summary.duplicateUploads} < ${2 * s2.length}`);
    log('every sheet stored and accepted once', { sheets: summary.sheets, duplicateUploads: summary.duplicateUploads, batches: summary.batches });
  },
};
