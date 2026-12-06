import type { Scenario } from '../scenario.ts';
import { allocatedExam, cardProgress, releaseCards, scaledApplicants, waitSeatHolders } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

/**
 * Scenario 4: admit cards for the whole exam are generated in the background by several
 * workers. One worker dies halfway (between writing a PDF to S3 and marking the card READY,
 * the worst moment). The run must finish with no gaps and no duplicates.
 *
 * For a live demo, use real kills instead of the fault switch:
 *   docker compose up -d --scale admitcard-worker=3 ; docker compose kill admitcard-worker
 */
export const s04: Scenario = {
  id: '4',
  title: 'Admit cards: background generation, a worker dies halfway, no gaps and no duplicates',
  async run({ sys, random, examId, log }) {
    const n = scaledApplicants();
    const { eligible } = await allocatedExam(sys, examId, random, n);
    await waitSeatHolders(sys, examId, eligible);
    log('allocation committed; admitcard has every seat', { eligible });

    const started = Date.now();
    const created = await releaseCards(sys, examId, { crashAfterCards: Math.max(1, Math.floor(eligible / 2)) });
    invariant(created === eligible, `release created ${created} cards for ${eligible} seat holders`);

    const half = await waitFor('half the cards ready', async () => {
      const p = await cardProgress(sys, examId);
      return p.ready >= eligible / 2 ? p : undefined;
    }, { timeoutMs: 600_000, intervalMs: 1_000 });
    log('halfway', { ready: half.ready, pending: half.pending, faultArmed: half.faultArmed });

    const done = await waitFor('every card ready', async () => {
      const p = await cardProgress(sys, examId);
      return p.pending === 0 && p.ready === eligible ? p : undefined;
    }, { timeoutMs: 900_000, intervalMs: 1_000 });
    invariant(!done.faultArmed, 'the worker crash fault never fired');
    const seconds = (Date.now() - started) / 1000;
    log('all cards ready after a worker crash', { ready: done.ready, seconds: Math.round(seconds), cardsPerSecond: Math.round(done.ready / seconds) });

    // Releasing again changes nothing.
    invariant((await releaseCards(sys, examId)) === 0, 'second release created cards');
    const after = await cardProgress(sys, examId);
    invariant(after.ready === eligible && after.pending === 0 && after.superseded === 0, `release is not idempotent: ${JSON.stringify(after)}`);
  },
};
