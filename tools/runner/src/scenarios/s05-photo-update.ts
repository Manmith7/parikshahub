import { checkerDb } from '../checker.ts';
import { applicationBody, pngImage } from '../fixtures.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { allocatedExam, cardProgress, releaseCards, scaledApplicants, waitSeatHolders } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface CardStatus {
  status: string;
  version?: number;
  position?: number;
}

interface CardVersion {
  id: string;
  version: number;
  status: string;
  reason: string;
  priority: string;
  verifyUrl: string;
}

/**
 * Scenario 5: a candidate changes their photo after their card was generated, while the
 * bulk run is still going. Only their card is regenerated, it jumps ahead of the bulk
 * backlog (ready within 10 s), and the old card's QR now says INVALID.
 */
export const s05: Scenario = {
  id: '5',
  title: 'Photo update during the bulk run: only that card is regenerated, ahead of the backlog',
  async run({ sys, seed, random, examId, log }) {
    const admin = await sys.admin();
    const cand = await sys.signupCandidate(seed, 's05');
    expectStatus(
      await sys.api('POST', `/api/application/exams/${examId}/application`, { token: cand.token, body: applicationBody(random, { feeWaiver: true }) }),
      201,
    );
    const upload = (rgb: [number, number, number]) =>
      sys.api('PUT', `/api/application/exams/${examId}/application/photo`, {
        token: cand.token,
        raw: { data: pngImage(60, 75, rgb), contentType: 'image/png' },
      });
    expectStatus(await upload([40, 90, 160]), 200);

    const n = scaledApplicants();
    const { eligible } = await allocatedExam(sys, examId, random, n, { extraEligible: 1 });
    await waitSeatHolders(sys, examId, eligible);
    await releaseCards(sys, examId);

    const mine = () => sys.api<CardStatus>('GET', `/api/admitcard/exams/${examId}/admitcard`, { token: cand.token });
    const first = await waitFor('the candidate\'s first card is ready', async () => {
      const r = (await mine()).body;
      return r.status === 'READY' ? r : undefined;
    }, { timeoutMs: 300_000, intervalMs: 300 });
    const backlogAtUpload = (await cardProgress(sys, examId)).pending;
    invariant(backlogAtUpload > 0, 'bulk run already finished before the photo change; raise SCENARIO_SCALE');
    log('first card ready, bulk still running', { version: first.version, backlog: backlogAtUpload });

    const t0 = Date.now();
    expectStatus(await upload([170, 60, 50]), 200);
    const second = await waitFor('the regenerated card is ready', async () => {
      const r = (await mine()).body;
      return r.status === 'READY' && r.version === (first.version ?? 0) + 1 ? r : undefined;
    }, { timeoutMs: 30_000, intervalMs: 200 });
    const ms = Date.now() - t0;
    const backlogAtReady = (await cardProgress(sys, examId)).pending;
    log('regenerated card ready', { version: second.version, ms, backlogStillPending: backlogAtReady });
    invariant(ms <= 10_000, `regenerated card took ${ms} ms (limit 10 s)`);
    invariant(backlogAtReady > 0, 'the bulk backlog drained first, so the jump ahead is not shown');

    // Old card invalid, new card valid, and nobody else's card changed.
    const history = expectStatus(
      await sys.api<CardVersion[]>('GET', `/api/admitcard/admin/exams/${examId}/candidates/${cand.candidateId}/admitcards`, { token: admin }),
      200,
    );
    invariant(history.length === 2, `expected 2 card versions, found ${history.length}`);
    const [v1, v2] = history;
    invariant(v1!.status === 'SUPERSEDED' && v2!.status === 'READY', `versions are ${v1!.status}/${v2!.status}`);
    invariant(v2!.reason === 'PHOTO_CHANGED' && v2!.priority === 'URGENT', `v2 is ${v2!.reason}/${v2!.priority}`);
    const verify = async (url: string) => (await sys.api<{ status: string }>('GET', `/api/admitcard/public${new URL(url).pathname}`)).body.status;
    invariant((await verify(v1!.verifyUrl)) === 'INVALID_REPLACED', 'old card QR still verifies');
    invariant((await verify(v2!.verifyUrl)) === 'VALID', 'new card QR does not verify');

    const done = await waitFor('bulk run finished', async () => {
      const p = await cardProgress(sys, examId);
      return p.pending === 0 ? p : undefined;
    }, { timeoutMs: 600_000, intervalMs: 1_000 });
    invariant(done.superseded === 1, `${done.superseded} cards were superseded; only this candidate's should be`);
    invariant(done.ready === eligible, `${done.ready} cards ready for ${eligible} seat holders`);

    // Exactly one reissue notification, and the public read model moved to v2.
    await waitFor('one reissue notification', async () => {
      const r = await checkerDb('notification').query(
        `select count(*)::int n from notifications where exam_id = $1 and candidate_id = $2 and kind = 'ADMIT_CARD_REISSUED'`,
        [examId, cand.candidateId],
      );
      return r.rows[0].n === 1;
    });
    await waitFor('lookup read model shows v2', async () => {
      const r = await sys.api<CardStatus>('GET', `/api/lookup/exams/${examId}/admitcard`, { token: cand.token });
      return r.status === 200 && r.body.version === v2!.version && r.body.status === 'READY';
    });
  },
};
