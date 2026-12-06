import { checkerDb } from '../checker.ts';
import { applicationBody } from '../fixtures.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { invariant, waitFor } from '../util.ts';

interface FeeView {
  status: string;
  orders: { orderId: string; status: string }[];
}

/**
 * Scenario 1: an applicant pays. The gateway times out, then sends the success callback
 * twice, one of them an hour late. On top of that, the candidate retries checkout three
 * times at once while the gateway is hanging.
 */
export const s01: Scenario = {
  id: '1',
  title: 'Fee payment: gateway timeout, duplicate success callback (one an hour late)',
  async run({ sys, seed, random, examId, log }) {
    await sys.sim('POST', '/control/reset');
    const cand = await sys.signupCandidate(seed, 's01');
    expectStatus(
      await sys.api('POST', `/api/application/exams/${examId}/application`, { token: cand.token, body: applicationBody(random) }),
      201,
    );
    await waitFor('fee account opened from application.submitted', async () =>
      (await sys.api<FeeView>('GET', `/api/payment/exams/${examId}/fee`, { token: cand.token })).status === 200,
    );

    // Faults: create-order hangs past our 3 s timeout; each callback is sent twice and the
    // second copy is held back to be released "an hour later".
    expectStatus(await sys.sim('POST', '/control', { createDelayMs: 5_000, callbackCopies: 2, holdLastCallback: true }), 200);

    const attempts = await Promise.all(
      [1, 2, 3].map(() => sys.api<{ orderId: string; status: string }>('POST', `/api/payment/exams/${examId}/fee/checkout`, { token: cand.token })),
    );
    for (const a of attempts) expectStatus(a, 200, 202);
    const orderIds = new Set(attempts.map((a) => a.body.orderId));
    invariant(orderIds.size === 1, `three concurrent checkouts produced ${orderIds.size} orders`);
    const orderId = attempts[0]!.body.orderId;
    log('checkout timed out at the gateway', { orderId, statuses: attempts.map((a) => a.body.status) });

    // The gateway did create the order (the timeout was only on our side); the candidate pays there.
    await waitFor('gateway knows the order', async () => (await sys.sim('GET', `/orders?receipt=${orderId}`)).status === 200);
    expectStatus(await sys.sim('POST', `/orders/by-receipt/${orderId}/pay`, { outcome: 'success' }), 200);

    await waitFor('fee marked PAID by the first callback', async () => {
      const fee = await sys.api<FeeView>('GET', `/api/payment/exams/${examId}/fee`, { token: cand.token });
      return fee.body.status === 'PAID';
    });

    const retry = await sys.api('POST', `/api/payment/exams/${examId}/fee/checkout`, { token: cand.token });
    invariant(retry.status === 409, `checkout after payment should be refused, got ${retry.status}`);

    // An hour later (on this exam's clock) the duplicate callback finally arrives,
    // and the reconciliation timer for the order comes due as well.
    await sys.setClock(examId, { advanceMs: 60 * 60_000 });
    const released = expectStatus(await sys.sim<{ released: number }>('POST', '/control/release-held'), 200);
    invariant(released.released === 1, `expected 1 held callback, released ${released.released}`);

    const db = checkerDb('payment');
    await waitFor('both callback copies recorded', async () => {
      const r = await db.query(`select count(*)::int n from gateway_events where order_id = $1 and source = 'CALLBACK'`, [orderId]);
      return r.rows[0].n >= 2;
    });
    await waitFor('reconciliation timer ran', async () => {
      const r = await db.query(
        `select count(*)::int n from scheduled_tasks where payload->>'orderId' = $1 and status = 'done'`,
        [orderId],
      );
      return r.rows[0].n >= 1;
    }, { timeoutMs: 20_000 });

    const charges = await db.query(`select count(*)::int n from ledger where exam_id = $1 and kind = 'FEE_CHARGE'`, [examId]);
    invariant(charges.rows[0].n === 1, `expected exactly 1 fee charge, found ${charges.rows[0].n}`);
    await sys.sim('POST', '/control/reset');
    log('duplicate and late callbacks were no-ops', { charges: charges.rows[0].n });
  },
};
