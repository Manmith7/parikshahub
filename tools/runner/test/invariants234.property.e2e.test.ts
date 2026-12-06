import fc from 'fast-check';
import { HubClient, prepareSheet } from '@ph/sim-scanning-hub';
import type { Option } from '@ph/omr';
import { afterAll, describe, it } from 'vitest';
import { System, checkInvariant2, checkInvariant3, checkInvariant4, closeChecker, expectStatus, newExamId, rng, waitFor } from '../src/index.ts';
import {
  type BulkApplication,
  type RosterRow,
  allocationFinished,
  allocationSummary,
  candidateMarks,
  createCentres,
  hubToken,
  makeApplications,
  randomKey,
  scanSummary,
  sheetIdOf,
  startAllocation,
  submitApplications,
} from '../src/setup.ts';

/**
 * Invariants 2, 3 and 4 under random action sequences, against the live system.
 *
 * Each run is a fresh exam driven by a generated sequence of: application batches (some
 * re-sent, as a duplicated delivery would), dry runs and commits of the allocation (repeated
 * commits included), centre cancellations, late applications after the commit, hub uploads
 * (normal, twice, two copies at once, broken off and resumed), and attendance from centre
 * devices (some absent, some delivered out of order). The order follows the exam's timeline
 * where reality forces it (no uploads before seats exist, no cancellations after the exam),
 * and is otherwise free.
 *
 * Invariants 2 and 4 are checked right after every action, while work is still in flight;
 * invariant 3 (which compares three services' databases) once the system has caught up.
 */
type UploadMode = 'normal' | 'twice' | 'concurrent' | 'abortResume';
type Action =
  | { kind: 'apply'; count: number; resend: boolean }
  | { kind: 'dryRun' }
  | { kind: 'commit' }
  | { kind: 'cancel'; pick: number }
  | { kind: 'upload'; pick: number; mode: UploadMode }
  | { kind: 'attendance'; pick: number; absentShare: number; outOfOrder: boolean };

const action: fc.Arbitrary<Action> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant('apply' as const), count: fc.integer({ min: 5, max: 60 }), resend: fc.boolean() }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant('dryRun' as const) }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant('commit' as const) }), weight: 2 },
  { arbitrary: fc.record({ kind: fc.constant('cancel' as const), pick: fc.nat() }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant('upload' as const), pick: fc.nat(), mode: fc.constantFrom<UploadMode>('normal', 'twice', 'concurrent', 'abortResume') }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant('attendance' as const), pick: fc.nat(), absentShare: fc.constantFrom(0, 0.1, 0.5), outOfOrder: fc.boolean() }), weight: 2 },
);

afterAll(closeChecker);

describe('invariants 2, 3 and 4 under random action sequences', () => {
  it('never over-fills a centre, gives every eligible candidate exactly one seat, and never loses or double-scores a sheet', async () => {
    const sys = new System();
    const seed = Number(process.env.PROPERTY_SEED ?? 20261206);
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 6, maxLength: 14 }), fc.nat(), async (actions, commitAt) => {
        run++;
        const examId = newExamId(`p234-${run}`, seed);
        const random = rng(seed + run);
        const admin = await sys.admin();
        // Four districts, so each hub's upload carries dozens of sheets; room for late applicants and cancellations.
        const DISTRICTS = ['D01', 'D02', 'D03', 'D04'];
        const layout = DISTRICTS.flatMap((d) => [
          ...[1, 2, 3].map((i) => ({ centreId: `${d}-C0${i}`, name: `Centre ${i}, ${d}`, district: d, status: 'ACTIVE' as const, shifts: 3, seatsPerShift: 12, groundFloorSeats: 3, scribeSeats: i === 1 ? 1 : 0 })),
          { centreId: `${d}-SB`, name: `Standby, ${d}`, district: d, status: 'STANDBY' as const, shifts: 3, seatsPerShift: 12, groundFloorSeats: 3, scribeSeats: 1 },
        ]);
        await createCentres(sys, examId, 300, layout);
        const pool: BulkApplication[] = makeApplications(random, 300).map((a, i) => ({
          ...a,
          districtPrefs: [0, 1, 2].map((k) => DISTRICTS[(i + k) % DISTRICTS.length]!),
        }));
        const key = randomKey(random);
        let used = 0;
        const sent: BulkApplication[][] = [];
        let committed = false;
        let examHeld = false; // once sheets arrive, the exam has happened
        let attendanceSeq = 1;

        const eligibleSent = () => new Set(sent.flat().filter((a) => a.feeWaiver).map((a) => a.candidateId)).size;
        const roster = async () => expectStatus(await sys.api<RosterRow[]>('GET', `/api/scan/hub/exams/${examId}/roster`, { token: admin }), 200);
        const settle = async () => {
          const expected = eligibleSent();
          await waitFor('allocation caught up', async () => {
            const s = await allocationSummary(sys, examId);
            return s.eligible === expected && (!committed || s.assigned === expected);
          }, { timeoutMs: 120_000, intervalMs: 500 });
          if (examHeld) await waitFor('scanning caught up', async () => !(await scanSummary(sys, examId)).byStatus.RECEIVED, { timeoutMs: 120_000, intervalMs: 500 });
        };

        // Every run starts with some applicants, so there is something to allocate.
        // ...and holds a commit somewhere, so the later stages are reached.
        const all: Action[] = [{ kind: 'apply', count: 120, resend: false }, ...actions];
        all.splice(1 + (commitAt % all.length), 0, { kind: 'commit' });
        const done: string[] = [];
        for (const a of all) {
          switch (a.kind) {
            case 'apply': {
              if (examHeld || used >= pool.length) continue;
              const batch = pool.slice(used, used + a.count);
              used += batch.length;
              sent.push(batch);
              await submitApplications(sys, examId, batch);
              if (a.resend && sent.length > 1) await submitApplications(sys, examId, sent[Math.floor(random() * (sent.length - 1))]!);
              break;
            }
            case 'dryRun':
            case 'commit': {
              if (sent.length === 0) continue;
              await settle();
              const r = await allocationFinished(sys, examId, await startAllocation(sys, examId, { mode: a.kind === 'commit' ? 'COMMIT' : 'DRY_RUN' }));
              if (a.kind === 'commit' && r.status === 'DONE') committed = true;
              break;
            }
            case 'cancel': {
              if (!committed || examHeld) continue;
              const places = [...new Set((await roster()).map((r) => r.centreId))].sort();
              if (places.length < 2) break;
              const r = await sys.api('POST', `/api/allocation/admin/exams/${examId}/centres/${places[a.pick % places.length]}/cancel`, { token: admin });
              // 409 = not enough free suitable seats: refused whole, which is also correct.
              if (r.status !== 200 && r.status !== 409) throw new Error(`cancel returned ${r.status}`);
              break;
            }
            case 'upload': {
              if (!committed) continue;
              await settle();
              const rows = await roster();
              const districts = [...new Set(rows.map((r) => r.district))].sort();
              if (districts.length === 0) break;
              const d = districts[a.pick % districts.length]!;
              const mine = rows.filter((r) => r.district === d);
              const marks: Map<string, Option[][]> = candidateMarks(random, key, mine.map((r) => r.rollNumber));
              const sheets = mine.map((r) => prepareSheet({ sheetId: sheetIdOf(r), rollNumber: r.rollNumber, centreId: r.centreId, shift: r.shift, marks: marks.get(r.rollNumber)! }));
              const token = await hubToken(sys, Number(d.slice(1)));
              const client = () => new HubClient({ baseUrl: sys.gateway, token });
              const batchId = `H${d.slice(1)}-${examId}-${a.pick % 3}`; // the same batch id can come round again
              examHeld = true;
              if (a.mode === 'normal') await client().upload(examId, batchId, sheets);
              if (a.mode === 'twice') {
                await client().upload(examId, batchId, sheets);
                await client().complete(examId, batchId);
                await client().upload(examId, batchId, sheets);
              }
              if (a.mode === 'concurrent') await Promise.all([client().upload(examId, batchId, sheets), client().upload(examId, batchId, sheets)]);
              if (a.mode === 'abortResume') {
                await client().upload(examId, batchId, sheets, { abortAfter: 0.5, truncateIndex: Math.floor(sheets.length / 3) });
                await client().resume(examId, batchId, sheets);
              }
              await client().complete(examId, batchId);
              break;
            }
            case 'attendance': {
              if (!committed) continue;
              const rows = await roster();
              const places = [...new Set(rows.map((r) => `${r.centreId}|${r.shift}`))].sort();
              if (places.length === 0) break;
              const [centreId, shift] = places[a.pick % places.length]!.split('|') as [string, string];
              const group = rows.filter((r) => r.centreId === centreId && r.shift === Number(shift));
              const send = (seq: number, status: (r: RosterRow) => 'PRESENT' | 'ABSENT', at: Date) =>
                sys.api('POST', `/api/scan/attendance/exams/${examId}`, {
                  token: admin,
                  body: { centreId, shift: Number(shift), deviceSeq: seq, marks: group.map((r) => ({ rollNumber: r.rollNumber, status: status(r), markedAt: at.toISOString() })) },
                });
              const first = attendanceSeq++;
              const second = attendanceSeq++;
              const absent = (r: RosterRow) => (random() < a.absentShare ? 'ABSENT' : 'PRESENT');
              const final = (r: RosterRow) => absent(r);
              // A device's later correction can arrive before its earlier record.
              if (a.outOfOrder) {
                await send(second, final, new Date(Date.now() + 1_000));
                await send(first, () => 'ABSENT', new Date());
              } else {
                await send(first, () => 'PRESENT', new Date());
                await send(second, final, new Date(Date.now() + 1_000));
              }
              break;
            }
          }
          done.push(a.kind === 'upload' ? `upload:${a.mode}` : a.kind);
          // Under load, at this very moment:
          await checkInvariant2(sys, examId);
          await checkInvariant4(sys, examId);
        }
        // Once everything has caught up:
        await settle();
        await checkInvariant2(sys, examId);
        await checkInvariant3(sys, examId);
        await checkInvariant4(sys, examId);
        const scan = await scanSummary(sys, examId);
        console.log(JSON.stringify({ run, examId, actions: done, eligible: eligibleSent(), sheets: scan.byStatus, duplicateUploads: scan.duplicateUploads }));
      }),
      { numRuns: Number(process.env.PROPERTY_RUNS ?? 10), seed, endOnFailure: true },
    );
  });
});
