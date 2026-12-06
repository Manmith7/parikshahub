import pg from 'pg';
import { env } from './env.ts';
import type { System } from './system.ts';
import { invariant } from './util.ts';

/**
 * Test oracle. Reads every service's database through the read-only `ph_checker` role
 * (services themselves can never do this), and the simulators' own records, and checks
 * the invariants against ground truth rather than against what the APIs claim.
 */
const pools = new Map<string, pg.Pool>();

export function checkerDb(db: string): pg.Pool {
  let pool = pools.get(db);
  if (!pool) {
    pool = new pg.Pool({ connectionString: env.checkerUrlTemplate.replace('{db}', db), max: 4 });
    pools.set(db, pool);
  }
  return pool;
}

export async function closeChecker(): Promise<void> {
  await Promise.all([...pools.values()].map((p) => p.end()));
  pools.clear();
}

export interface InvariantReport {
  invariant: string;
  ok: boolean;
  detail: string;
}

/**
 * Invariant 1 (fee part): no candidate is charged the exam fee more than once.
 * Checked three ways: our ledger, the simulator's captures (the money actually taken),
 * and the events we announced.
 */
export async function checkInvariant1(sys: System, examId: string): Promise<InvariantReport> {
  const db = checkerDb('payment');
  const dupLedger = await db.query(
    `select candidate_id, count(*)::int n from ledger where exam_id = $1 and kind = 'FEE_CHARGE' group by 1 having count(*) > 1`,
    [examId],
  );
  invariant(dupLedger.rowCount === 0, `ledger has more than one FEE_CHARGE for ${JSON.stringify(dupLedger.rows)}`);

  const doubleCaptures = await db.query(`select count(*)::int n from ledger where exam_id = $1 and kind = 'DUPLICATE_CHARGE'`, [examId]);
  invariant(doubleCaptures.rows[0].n === 0, `${doubleCaptures.rows[0].n} duplicate captures recorded`);

  const accounts = await db.query<{ candidate_id: string; status: string; charges: number }>(
    `select a.candidate_id, a.status,
            (select count(*)::int from ledger l where l.exam_id = a.exam_id and l.candidate_id = a.candidate_id and l.kind = 'FEE_CHARGE') charges
       from fee_accounts a where a.exam_id = $1`,
    [examId],
  );
  for (const a of accounts.rows) {
    const expected = a.status === 'PAID' ? 1 : 0;
    invariant(a.charges === expected, `candidate ${a.candidate_id} is ${a.status} with ${a.charges} fee charges`);
  }

  // Money actually captured at the gateway, mapped back to candidates through our orders.
  const orderRows = await db.query<{ id: string; candidate_id: string }>(
    `select id, candidate_id from orders where exam_id = $1 and purpose = 'EXAM_FEE'`,
    [examId],
  );
  const capturesRes = await sys.sim<{ receipt: string }[]>('GET', '/control/captures');
  const byOrder = new Map(orderRows.rows.map((o) => [o.id, o.candidate_id]));
  const perCandidate = new Map<string, number>();
  for (const c of capturesRes.body) {
    const cand = byOrder.get(c.receipt);
    if (cand) perCandidate.set(cand, (perCandidate.get(cand) ?? 0) + 1);
  }
  for (const [cand, n] of perCandidate) invariant(n <= 1, `gateway captured ${n} payments from candidate ${cand}`);

  const events = await db.query(
    `select aggregate_id, count(distinct event_id)::int n from outbox
      where exam_id = $1 and type = 'payment.fee_cleared' group by 1 having count(distinct event_id) > 1`,
    [examId],
  );
  invariant(events.rowCount === 0, `fee_cleared announced more than once for ${JSON.stringify(events.rows)}`);

  return {
    invariant: '1 (fee charged at most once)',
    ok: true,
    detail: `${accounts.rowCount} fee accounts, ${[...perCandidate.values()].reduce((a, b) => a + b, 0)} gateway captures, no duplicates`,
  };
}
