import fc from 'fast-check';
import { afterAll, describe, it } from 'vitest';
import { System, applicationBody, checkInvariant1, closeChecker, expectStatus, newExamId, rng, waitFor } from '../src/index.ts';

/**
 * Invariant 1 under random action sequences: whatever order checkouts, payments, failed
 * payments, fault changes, late callbacks and clock jumps happen in, the candidate is
 * never charged twice. Checked after every single action, not just at the end.
 */
type Action =
  | { kind: 'checkout'; concurrency: number }
  | { kind: 'pay'; outcome: 'success' | 'failure' }
  | { kind: 'faults'; createDelayMs: number; callbackCopies: number; holdLastCallback: boolean; staleStatus: boolean }
  | { kind: 'releaseHeld' }
  | { kind: 'advanceClock'; minutes: number };

const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({ kind: fc.constant('checkout' as const), concurrency: fc.integer({ min: 1, max: 4 }) }),
  fc.record({ kind: fc.constant('pay' as const), outcome: fc.constantFrom('success' as const, 'failure' as const) }),
  fc.record({
    kind: fc.constant('faults' as const),
    createDelayMs: fc.constantFrom(0, 0, 4_000),
    callbackCopies: fc.integer({ min: 1, max: 3 }),
    holdLastCallback: fc.boolean(),
    staleStatus: fc.boolean(),
  }),
  fc.record({ kind: fc.constant('releaseHeld' as const) }),
  fc.record({ kind: fc.constant('advanceClock' as const), minutes: fc.constantFrom(1, 5, 20) }),
);

interface FeeView {
  status: string;
  orders: { orderId: string; status: string }[];
}

afterAll(closeChecker);

describe('invariant 1 under random action sequences', () => {
  it('never charges a candidate twice', async () => {
    const sys = new System();
    const seed = Number(process.env.PROPERTY_SEED ?? 20261206);
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 3, maxLength: 9 }), async (actions) => {
        await sys.sim('POST', '/control/reset');
        const examId = newExamId('p01', seed);
        const cand = await sys.signupCandidate(seed, 'p01');
        expectStatus(await sys.api('POST', `/api/application/exams/${examId}/application`, { token: cand.token, body: applicationBody(rng(seed)) }), 201);
        await waitFor('fee account', async () => (await sys.api('GET', `/api/payment/exams/${examId}/fee`, { token: cand.token })).status === 200);

        for (const a of actions) {
          switch (a.kind) {
            case 'checkout':
              await Promise.all(Array.from({ length: a.concurrency }, () => sys.api('POST', `/api/payment/exams/${examId}/fee/checkout`, { token: cand.token })));
              break;
            case 'pay': {
              const fee = await sys.api<FeeView>('GET', `/api/payment/exams/${examId}/fee`, { token: cand.token });
              for (const o of fee.body.orders) await sys.sim('POST', `/orders/by-receipt/${o.orderId}/pay`, { outcome: a.outcome });
              break;
            }
            case 'faults':
              await sys.sim('POST', '/control', { createDelayMs: a.createDelayMs, callbackCopies: a.callbackCopies, holdLastCallback: a.holdLastCallback, staleStatus: a.staleStatus });
              break;
            case 'releaseHeld':
              await sys.sim('POST', '/control/release-held');
              break;
            case 'advanceClock':
              await sys.setClock(examId, { advanceMs: a.minutes * 60_000 });
              await new Promise((r) => setTimeout(r, 1_500)); // let due timers fire
              break;
          }
          await checkInvariant1(sys, examId);
        }
        // Drain: deliver anything held back, let callbacks land, check once more.
        await sys.sim('POST', '/control/reset');
        await sys.sim('POST', '/control/release-held');
        await new Promise((r) => setTimeout(r, 1_500));
        await checkInvariant1(sys, examId);
      }),
      { numRuns: Number(process.env.PROPERTY_RUNS ?? 12), seed, endOnFailure: true },
    );
  });
});
