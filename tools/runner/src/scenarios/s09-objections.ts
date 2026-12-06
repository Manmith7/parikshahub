import { checkerDb } from '../checker.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { examWithFinalMarks, scaledApplicants } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

type Letter = 'A' | 'B' | 'C' | 'D';
type Payer = 'normal' | 'double' | 'late' | 'never';
interface Planned {
  candidateId: string;
  shift: number;
  question: number;
  claimed: Letter;
  payer: Payer;
  objectionId?: string;
  orderId?: string;
}
interface KeyPlan {
  answers: string;
  alsoAccept: Record<string, Letter[]>;
  dropped: number[];
}
interface Summary {
  total: number;
  byStatus: Record<string, number>;
}
interface OrderView {
  orderId: string;
  status: string;
}

const LETTERS: Letter[] = ['A', 'B', 'C', 'D'];
const FEE = 10_000;

/** Whether a key gives the claimed answer the mark: the runner's own rule, written apart from the service. */
function favours(key: KeyPlan, q: number, claimed: Letter): boolean {
  return key.dropped.includes(q) || key.answers[q - 1] === claimed || (key.alsoAccept[String(q)] ?? []).includes(claimed);
}

async function pool<T>(items: readonly T[], width: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: width }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

/**
 * Scenario 9: 12,000 objections are filed against the provisional keys and paid for, ₹100
 * each, while the gateway sends every callback twice and some candidates press "pay" twice
 * at once. The final keys change answers, accept a second answer and drop a question; some
 * candidates pay only after that. Upheld objections are refunded while the gateway loses
 * some refund responses (after processing them) and fails others; a later final key upholds
 * a few objections that were rejected before. Every upheld objection is refunded exactly once.
 */
export const s09: Scenario = {
  id: '9',
  title: '12,000 objections filed and paid for; upheld ones refunded exactly once',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    await sys.sim('POST', '/control/reset');
    const { truth } = await examWithFinalMarks(sys, examId, random, scaledApplicants(), { stage: 'PROVISIONAL' });
    const sat = (await checkerDb('evaluation').query<{ candidate_id: string; shift: number }>(`select candidate_id, shift from responses where exam_id = $1 order by candidate_id`, [examId])).rows;

    // Final keys: per shift, 3 answers changed, 1 question with a second correct answer, 1 dropped.
    const provisional: Record<number, KeyPlan> = {};
    const final: Record<number, KeyPlan> = {};
    const contested: Record<number, number[]> = {};
    for (const s of [1, 2, 3]) {
      provisional[s] = { answers: truth[s]!, alsoAccept: {}, dropped: [] };
      const qs = new Set<number>();
      while (qs.size < 5) qs.add(1 + Math.floor(random() * 150));
      const [c1, c2, c3, both, dropped] = [...qs] as [number, number, number, number, number];
      const answers = [...truth[s]!].map((a, i) => ([c1, c2, c3].includes(i + 1) ? LETTERS[(LETTERS.indexOf(a as Letter) + 1) % 4]! : a)).join('');
      const second = LETTERS[(LETTERS.indexOf(truth[s]![both - 1] as Letter) + 2) % 4]!;
      final[s] = { answers, alsoAccept: { [String(both)]: [second] }, dropped: [dropped] };
      contested[s] = [c1, c2, c3, both, dropped];
    }
    // A later correction to shift 1's final key accepts one more answer on one more question.
    const lateQ = (() => {
      for (;;) {
        const q = 1 + Math.floor(random() * 150);
        if (!contested[1]!.includes(q)) return q;
      }
    })();
    const lateAnswer = LETTERS[(LETTERS.indexOf(truth[1]![lateQ - 1] as Letter) + 1) % 4]!;
    const final1b: KeyPlan = { ...final[1]!, alsoAccept: { ...final[1]!.alsoAccept, [String(lateQ)]: [lateAnswer] } };

    // The objections: about a third argue for what the final key will say, the rest anything.
    const target = Math.min(12_000, sat.length * 3);
    const order = [...sat].sort(() => random() - 0.5);
    const planned: Planned[] = [];
    const byCandidate = new Map<string, Planned[]>();
    for (const c of order) {
      if (planned.length >= target) break;
      const mine: Planned[] = [];
      const k = 1 + Math.floor(random() * 3);
      while (mine.length < k && planned.length + mine.length < target) {
        const r = random();
        let question: number;
        let claimed: Letter;
        if (r < 0.35) {
          question = contested[c.shift]![Math.floor(random() * 5)]!;
          const f = final[c.shift]!;
          claimed = (f.alsoAccept[String(question)]?.[0] ?? f.answers[question - 1]) as Letter;
        } else if (r < 0.38 && c.shift === 1) {
          [question, claimed] = [lateQ, lateAnswer];
        } else {
          question = 1 + Math.floor(random() * 150);
          claimed = LETTERS[Math.floor(random() * 4)]!;
        }
        if (mine.some((m) => m.question === question)) continue;
        const p = random();
        const payer: Payer = p < 0.03 ? 'never' : p < 0.06 ? 'late' : p < 0.11 ? 'double' : 'normal';
        mine.push({ candidateId: c.candidate_id, shift: c.shift, question, claimed, payer });
      }
      planned.push(...mine);
      byCandidate.set(c.candidate_id, mine);
    }

    // Act as each candidate (they were created in bulk, without passwords).
    const tokens = new Map<string, string>();
    const ids = [...byCandidate.keys()];
    for (let i = 0; i < ids.length; i += 5_000) {
      const r = expectStatus(await sys.api<{ tokens: Record<string, string> }>('POST', '/api/admin/test/candidate-tokens', { token: admin, body: { candidateIds: ids.slice(i, i + 5_000) } }), 200);
      for (const [id, t] of Object.entries(r.tokens)) tokens.set(id, t);
    }

    let started = Date.now();
    await pool([...byCandidate], 32, async ([candidateId, mine]) => {
      const rows = expectStatus(
        await sys.api<{ id: string; question: number }[]>('POST', `/api/evaluation/exams/${examId}/objections`, {
          token: tokens.get(candidateId)!,
          body: { objections: mine.map((m) => ({ question: m.question, claimed: m.claimed })) },
        }),
        201,
      );
      for (const m of mine) m.objectionId = rows.find((r) => r.question === m.question)!.id;
    });
    log('objections filed', { objections: planned.length, candidates: byCandidate.size, seconds: Math.round((Date.now() - started) / 1000) });

    // Pay. The gateway sends every callback twice; some candidates press "pay" twice at once.
    expectStatus(await sys.sim('POST', '/control', { callbackCopies: 2 }), 200);
    const checkout = async (m: Planned): Promise<OrderView> => {
      for (let attempt = 0; ; attempt++) {
        const r = await sys.api<OrderView>('POST', `/api/payment/exams/${examId}/objections/${m.objectionId}/checkout`, { token: tokens.get(m.candidateId)! });
        if (r.status === 200 || r.status === 202) return r.body;
        // The fee row arrives by event; until then the objection is "still processing".
        invariant(r.status === 409 && attempt < 60, `objection checkout returned ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
        await new Promise((res) => setTimeout(res, 500));
      }
    };
    const pay = async (m: Planned) => {
      if (m.payer === 'double') {
        const [a, b] = await Promise.all([checkout(m), checkout(m)]);
        invariant(a.orderId === b.orderId, `two checkouts for objection ${m.objectionId} opened two orders`);
        m.orderId = a.orderId;
        await waitFor('gateway knows the order', async () => (await sys.sim('GET', `/orders?receipt=${m.orderId}`)).status === 200);
        const [p1, p2] = await Promise.all([sys.sim('POST', `/orders/by-receipt/${m.orderId}/pay`, {}), sys.sim('POST', `/orders/by-receipt/${m.orderId}/pay`, {})]);
        invariant([p1.status, p2.status].sort().join() === '200,409', `double payment at the gateway: ${p1.status}, ${p2.status}`);
        return;
      }
      m.orderId = (await checkout(m)).orderId;
      await waitFor('gateway knows the order', async () => (await sys.sim('GET', `/orders?receipt=${m.orderId}`)).status === 200);
      expectStatus(await sys.sim('POST', `/orders/by-receipt/${m.orderId}/pay`, {}), 200);
    };
    started = Date.now();
    const onTime = planned.filter((m) => m.payer === 'normal' || m.payer === 'double');
    await pool(onTime, 48, pay);
    const summary = async () => expectStatus(await sys.api<Summary>('GET', `/api/evaluation/admin/exams/${examId}/objections/summary`, { token: admin }), 200);
    await waitFor('every on-time fee seen by evaluation', async () => (await summary()).byStatus.PAID === onTime.length, { timeoutMs: 300_000, intervalMs: 1_000 });
    log('objection fees paid', { paid: onTime.length, doubleClicks: planned.filter((m) => m.payer === 'double').length, seconds: Math.round((Date.now() - started) / 1000) });

    // The gateway now loses 20% of refund answers (after refunding) and fails 10% outright.
    expectStatus(await sys.sim('POST', '/control', { refundLostResponseRate: 0.2, refundErrorRate: 0.1 }), 200);
    const publishFinal = async (s: number, k: KeyPlan, reason: string) =>
      expectStatus(await sys.api('POST', `/api/evaluation/admin/exams/${examId}/keys`, { token: admin, body: { shift: s, stage: 'FINAL', answers: k.answers, alsoAccept: k.alsoAccept, dropped: k.dropped, reason } }), 201);
    for (const s of [1, 2, 3]) await publishFinal(s, final[s]!, 'Final key after objections: 3 answers corrected, 1 question with two answers, 1 dropped');

    // Some candidates' payments complete only now: judged on arrival against the final key.
    const late = planned.filter((m) => m.payer === 'late');
    await pool(late, 32, pay);
    // And a later correction to shift 1 upholds objections that were rejected before.
    await publishFinal(1, final1b, `Final key corrected: Q${lateQ} also accepts ${lateAnswer}`);

    // What the runner expects, by its own rule.
    const expected = new Map<string, string>();
    for (const m of planned) {
      if (m.payer === 'never') expected.set(m.objectionId!, 'AWAITING_PAYMENT');
      else {
        const f = m.shift === 1 ? final1b : final[m.shift]!;
        expected.set(m.objectionId!, favours(f, m.question, m.claimed) && !favours(provisional[m.shift]!, m.question, m.claimed) ? 'UPHELD' : 'REJECTED');
      }
    }
    const upheld = [...expected.values()].filter((s) => s === 'UPHELD').length;
    await waitFor('every paid objection decided', async () => {
      const s = await summary();
      return !s.byStatus.PAID && (s.byStatus.UPHELD ?? 0) === upheld;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });
    const actual = (await checkerDb('evaluation').query<{ id: string; status: string }>(`select id, status from objections where exam_id = $1`, [examId])).rows;
    const wrong = actual.filter((o) => expected.get(o.id) !== o.status);
    invariant(wrong.length === 0, `${wrong.length} objections decided differently from the runner's rule, e.g. ${JSON.stringify(wrong.slice(0, 3))}`);

    // Refunds: every upheld objection, exactly once, through the faults.
    started = Date.now();
    const refunds = await waitFor('every upheld objection refunded', async () => {
      const r = expectStatus(await sys.api<{ status: string; count: number; retried: number }[]>('GET', `/api/payment/admin/exams/${examId}/refunds/summary`, { token: admin }), 200);
      const done = r.find((x) => x.status === 'DONE');
      return done?.count === upheld && !r.some((x) => x.status === 'PENDING') ? done : undefined;
    }, { timeoutMs: 600_000, intervalMs: 2_000 });
    invariant(refunds.retried > 0, 'no refund needed a retry: the gateway faults did not bite');

    const ledger = expectStatus(await sys.api<{ kind: string; count: number; totalPaise: number | string }[]>('GET', `/api/payment/admin/exams/${examId}/ledger/summary`, { token: admin }), 200);
    const entry = (kind: string) => ledger.find((l) => l.kind === kind);
    const paid = planned.filter((m) => m.payer !== 'never').length;
    invariant(entry('OBJECTION_CHARGE')?.count === paid && Number(entry('OBJECTION_CHARGE')?.totalPaise) === paid * FEE, `charged ${JSON.stringify(entry('OBJECTION_CHARGE'))} for ${paid} paid objections`);
    invariant(entry('OBJECTION_REFUND')?.count === upheld && Number(entry('OBJECTION_REFUND')?.totalPaise) === upheld * FEE, `refunded ${JSON.stringify(entry('OBJECTION_REFUND'))} for ${upheld} upheld`);
    invariant(!entry('DUPLICATE_CHARGE'), 'a duplicate charge was recorded');

    const lateUpheld = planned.filter((m) => m.shift === 1 && m.question === lateQ && m.claimed === lateAnswer && m.payer !== 'never').length;
    log('upheld objections refunded exactly once', {
      objections: planned.length,
      paid,
      neverPaid: planned.length - paid,
      paidAfterFinalKey: late.length,
      upheld,
      upheldByLaterCorrection: lateUpheld,
      rejected: paid - upheld,
      refundsRetried: refunds.retried,
      refundSeconds: Math.round((Date.now() - started) / 1000),
      refundedPaise: upheld * FEE,
    });
    await sys.sim('POST', '/control/reset');
  },
};
