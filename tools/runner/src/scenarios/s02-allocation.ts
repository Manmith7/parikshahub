import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import {
  allocationFinished,
  allocationSummary,
  createCentres,
  makeApplications,
  scaledApplicants,
  startAllocation,
  submitApplications,
  waitEligible,
} from '../setup.ts';
import { invariant } from '../util.ts';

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
    const n = scaledApplicants();

    const created = await createCentres(sys, examId, n);
    const again = await createCentres(sys, examId, n);
    invariant(again.seats === 0, `resending centres created ${again.seats} extra seats`);
    log('centres created', created);

    const apps = makeApplications(random, n);
    await submitApplications(sys, examId, apps);
    const expectedEligible = apps.filter((a) => a.feeWaiver).length;
    const pwd = apps.filter((a) => a.feeWaiver && (a.accessibility.scribe || a.accessibility.groundFloor)).length;
    log('applications submitted', { total: n, expectedEligible, pwd });
    await waitEligible(sys, examId, expectedEligible);

    // Commit, with the worker killed after it has written everything but before the commit.
    const committed = await allocationFinished(sys, examId, await startAllocation(sys, examId, { mode: 'COMMIT', fault: 'crash' }));
    invariant(committed.status === 'DONE', `commit run failed: ${committed.error}`);
    invariant(committed.attempts >= 2, `expected the worker crash to force a second attempt, got ${committed.attempts}`);
    invariant(committed.stats?.placed === expectedEligible, `placed ${committed.stats?.placed} of ${expectedEligible}`);
    log('allocation committed after a worker crash', { attempts: committed.attempts, outputHash: committed.outputHash, stats: committed.stats });
    invariant((await allocationSummary(sys, examId)).assigned === expectedEligible, 'assigned count differs from eligible');

    // Rerun on the same data: identical result.
    const rerun = await allocationFinished(sys, examId, await startAllocation(sys, examId, { mode: 'DRY_RUN' }));
    invariant(rerun.status === 'DONE', `dry run failed: ${rerun.error}`);
    invariant(rerun.inputHash === committed.inputHash, 'rerun saw different input');
    invariant(rerun.outputHash === committed.outputHash, `rerun output ${rerun.outputHash} differs from committed ${committed.outputHash}`);
    log('rerun is identical', { outputHash: rerun.outputHash });

    // A second full commit would move people who hold admit cards: refused.
    const refused = await allocationFinished(sys, examId, await startAllocation(sys, examId, { mode: 'COMMIT' }));
    invariant(refused.status === 'FAILED', 'second commit should be refused');
    invariant((await allocationSummary(sys, examId)).assigned === expectedEligible, 'refused commit changed assignments');

    // Spot-check a scribe candidate's seat through the API.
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
