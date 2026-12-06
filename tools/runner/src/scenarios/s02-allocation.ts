import { DISTRICTS, applicationBody } from '../fixtures.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { invariant, seededUuid, waitFor } from '../util.ts';

interface Run {
  id: string;
  status: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
  attempts: number;
  inputHash: string | null;
  outputHash: string | null;
  error: string | null;
  stats: { eligible: number; placed: number; unplaced: number; matchesCommitted?: boolean | null } | null;
}

interface Summary {
  applications: number;
  eligible: number;
  activeSeats: number;
  assigned: number;
}

const FULL_SIZE = 900_000;

/** SCENARIO_SCALE scales the 9-lakh exam down for the live system (default 1%: 9,000 applicants, 450 centres). */
function scale(): number {
  const s = Number(process.env.SCENARIO_SCALE ?? 0.01);
  return Number.isFinite(s) && s > 0 && s <= 1 ? s : 0.01;
}

/**
 * Scenario 2: allocate seats for the whole exam. Applications arrive in random order,
 * a few candidates never clear their fee, accessibility needs must be met, and the
 * allocation worker is killed in the middle of the commit. Then the allocation is rerun
 * (dry) and must produce exactly the same result, and a second commit is refused.
 */
export const s02: Scenario = {
  id: '2',
  title: 'Seat allocation: 9 lakh (scaled), PwD seats, worker killed mid-commit, rerun is identical',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const n = Math.round(FULL_SIZE * scale());

    // 450 active centres (15 per district) with ~8% slack, plus one standby centre per district.
    const centresPerDistrict = 15;
    const seatsPerShift = Math.ceil((n * 1.08) / (DISTRICTS.length * centresPerDistrict * 3));
    const centres = DISTRICTS.flatMap((d) => [
      ...Array.from({ length: centresPerDistrict }, (_, i) => ({
        centreId: `${d}-C${String(i + 1).padStart(2, '0')}`,
        name: `Centre ${i + 1}, District ${d}`,
        district: d,
        status: 'ACTIVE' as const,
        shifts: 3,
        seatsPerShift,
        groundFloorSeats: Math.max(1, Math.floor(seatsPerShift * 0.1)),
        scribeSeats: i % 3 === 0 ? 1 : 0,
      })),
      { centreId: `${d}-SB`, name: `Standby, District ${d}`, district: d, status: 'STANDBY' as const, shifts: 3, seatsPerShift, groundFloorSeats: 1, scribeSeats: 1 },
    ]);
    const created = expectStatus(
      await sys.api<{ centres: number; seats: number }>('POST', `/api/allocation/admin/exams/${examId}/centres`, { token: admin, body: { centres } }),
      201,
    );
    // Sending the same centres again must not add seats.
    const again = expectStatus(
      await sys.api<{ centres: number; seats: number }>('POST', `/api/allocation/admin/exams/${examId}/centres`, { token: admin, body: { centres } }),
      201,
    );
    invariant(again.seats === 0, `resending centres created ${again.seats} extra seats`);
    log('centres created', { ...created, seatsPerShift });

    // Applications in random order; ~2% never clear their fee and must not get a seat.
    const base = Date.parse('2026-10-01T04:30:00Z');
    const apps = Array.from({ length: n }, () => {
      const unpaid = random() < 0.02;
      return {
        ...applicationBody(random, { feeWaiver: !unpaid }),
        candidateId: seededUuid(random),
        submittedAt: new Date(base + Math.floor(random() * 30 * 86_400_000)).toISOString(),
      };
    });
    const expectedEligible = apps.filter((a) => a.feeWaiver).length;
    const pwd = apps.filter((a) => a.feeWaiver && (a.accessibility.scribe || a.accessibility.groundFloor)).length;
    const BATCH = 1_500;
    for (let i = 0; i < apps.length; i += BATCH) {
      expectStatus(
        await sys.api('POST', `/api/application/admin/exams/${examId}/applications/bulk`, {
          token: admin,
          body: { applications: apps.slice(i, i + BATCH) },
          timeoutMs: 60_000,
        }),
        201,
        200,
      );
    }
    log('applications submitted', { total: n, expectedEligible, pwd });

    const summary = () => sys.api<Summary>('GET', `/api/allocation/admin/exams/${examId}/allocation/summary`, { token: admin });
    await waitFor(
      `allocation sees ${expectedEligible} eligible candidates`,
      async () => (await summary()).body.eligible === expectedEligible,
      { timeoutMs: 300_000, intervalMs: 1_000 },
    );

    const runOf = (runId: string) => sys.api<Run>('GET', `/api/allocation/admin/exams/${examId}/allocation/runs/${runId}`, { token: admin });
    const finished = (runId: string) =>
      waitFor(`run ${runId} finished`, async () => {
        const r = (await runOf(runId)).body;
        return r.status === 'DONE' || r.status === 'FAILED' ? r : undefined;
      }, { timeoutMs: 300_000, intervalMs: 1_000 });

    // Commit, with the worker killed after it has written everything but before the commit.
    const commit = expectStatus(
      await sys.api<{ runId: string }>('POST', `/api/allocation/admin/exams/${examId}/allocation/runs`, { token: admin, body: { mode: 'COMMIT', fault: 'crash' } }),
      202,
    );
    const committed = await finished(commit.runId);
    invariant(committed.status === 'DONE', `commit run failed: ${committed.error}`);
    invariant(committed.attempts >= 2, `expected the worker crash to force a second attempt, got ${committed.attempts}`);
    invariant(committed.stats?.placed === expectedEligible, `placed ${committed.stats?.placed} of ${expectedEligible}`);
    log('allocation committed after a worker crash', { attempts: committed.attempts, outputHash: committed.outputHash, stats: committed.stats });

    const after = (await summary()).body;
    invariant(after.assigned === expectedEligible, `${after.assigned} seats assigned, expected ${expectedEligible}`);

    // Rerun on the same data: identical result.
    const dry = expectStatus(
      await sys.api<{ runId: string }>('POST', `/api/allocation/admin/exams/${examId}/allocation/runs`, { token: admin, body: { mode: 'DRY_RUN' } }),
      202,
    );
    const rerun = await finished(dry.runId);
    invariant(rerun.status === 'DONE', `dry run failed: ${rerun.error}`);
    invariant(rerun.inputHash === committed.inputHash, 'rerun saw different input');
    invariant(rerun.outputHash === committed.outputHash, `rerun output ${rerun.outputHash} differs from committed ${committed.outputHash}`);
    log('rerun is identical', { outputHash: rerun.outputHash });

    // A second full commit would move people who hold admit cards: refused.
    const second = expectStatus(
      await sys.api<{ runId: string }>('POST', `/api/allocation/admin/exams/${examId}/allocation/runs`, { token: admin, body: { mode: 'COMMIT' } }),
      202,
    );
    const refused = await finished(second.runId);
    invariant(refused.status === 'FAILED', 'second commit should be refused');
    const final = (await summary()).body;
    invariant(final.assigned === expectedEligible, 'refused commit changed assignments');

    // Spot-check a PwD candidate's seat through the API.
    const scribe = apps.find((a) => a.feeWaiver && a.accessibility.scribe);
    if (scribe) {
      const seat = expectStatus(
        await sys.api<{ scribeRoom: boolean; centreId: string }>('GET', `/api/allocation/admin/exams/${examId}/candidates/${scribe.candidateId}/seat`, { token: admin }),
        200,
      );
      invariant(seat.scribeRoom, `scribe candidate seated outside a scribe room at ${seat.centreId}`);
    }
  },
};
