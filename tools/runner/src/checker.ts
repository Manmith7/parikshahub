import { HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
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

  const objections = await checkObjectionMoney(sys, examId, capturesRes.body);
  return {
    invariant: '1 (fee charged at most once; upheld objection refunded exactly once)',
    ok: true,
    detail: `${accounts.rowCount} fee accounts, ${[...perCandidate.values()].reduce((a, b) => a + b, 0)} gateway captures, no duplicates${objections}`,
  };
}

/**
 * The objection half of invariant 1, judged against both the gateway's own records and ours:
 * each objection charged at most once; every upheld objection refunded exactly once (one
 * refund at the gateway, one ledger entry); nothing refunded that was not upheld.
 */
async function checkObjectionMoney(sys: System, examId: string, captures: { receipt: string }[]): Promise<string> {
  const pay = checkerDb('payment');
  const orderRows = await pay.query<{ id: string; ref: string; gateway_payment_id: string | null }>(
    `select id, ref, gateway_payment_id from orders where exam_id = $1 and purpose = 'OBJECTION'`,
    [examId],
  );
  if (orderRows.rowCount === 0) return '';
  const objectionOfOrder = new Map(orderRows.rows.map((o) => [o.id, o.ref]));
  const capturedPerObjection = new Map<string, number>();
  for (const c of captures) {
    const ref = objectionOfOrder.get(c.receipt);
    if (ref) capturedPerObjection.set(ref, (capturedPerObjection.get(ref) ?? 0) + 1);
  }
  for (const [ref, n] of capturedPerObjection) invariant(n <= 1, `gateway captured ${n} payments for objection ${ref}`);
  const dupLedger = await pay.query(
    `select ref, kind, count(*)::int n from ledger where exam_id = $1 and kind in ('OBJECTION_CHARGE','OBJECTION_REFUND') group by 1, 2 having count(*) > 1`,
    [examId],
  );
  invariant(dupLedger.rowCount === 0, `objection ledger entries repeated: ${JSON.stringify(dupLedger.rows.slice(0, 5))}`);

  // Refunds still being paid must finish first (they retry on their own).
  await waitSettled(async () => (await pay.query(`select count(*)::int n from refunds where exam_id = $1 and status = 'PENDING'`, [examId])).rows[0].n === 0, 'objection refunds still pending');

  const upheld = new Set(
    (await checkerDb('evaluation').query<{ id: string }>(`select id from objections where exam_id = $1 and status = 'UPHELD'`, [examId])).rows.map((r) => r.id),
  );
  const ledgerRefunds = new Set(
    (await pay.query<{ ref: string }>(`select ref from ledger where exam_id = $1 and kind = 'OBJECTION_REFUND'`, [examId])).rows.map((r) => r.ref),
  );
  const paymentOf = new Map(orderRows.rows.filter((o) => o.gateway_payment_id).map((o) => [o.gateway_payment_id!, o.ref]));
  const gatewayRefunds = (await sys.sim<{ paymentId: string; amount: number }[]>('GET', '/control/refunds')).body.filter((r) => paymentOf.has(r.paymentId));
  const refundsPerObjection = new Map<string, number>();
  for (const r of gatewayRefunds) {
    const ref = paymentOf.get(r.paymentId)!;
    refundsPerObjection.set(ref, (refundsPerObjection.get(ref) ?? 0) + 1);
  }
  for (const [ref, n] of refundsPerObjection) {
    invariant(n === 1, `objection ${ref} was refunded ${n} times at the gateway`);
    invariant(upheld.has(ref), `objection ${ref} was refunded but is not upheld`);
  }
  for (const id of upheld) {
    invariant(refundsPerObjection.get(id) === 1, `upheld objection ${id} has no refund at the gateway`);
    invariant(ledgerRefunds.has(id), `upheld objection ${id} has no refund in the ledger`);
  }
  invariant(ledgerRefunds.size === upheld.size, `${ledgerRefunds.size} ledger refunds for ${upheld.size} upheld objections`);
  return `; ${capturedPerObjection.size} objection fees captured once each, ${upheld.size} upheld objections refunded exactly once`;
}

async function waitSettled(done: () => Promise<boolean>, what: string, timeoutMs = 120_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await done())) {
    invariant(Date.now() < until, what);
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

/**
 * Invariant 2: no centre ever has more candidates than seats. Checked per seat (no seat
 * twice), per centre-shift (assigned <= seat rows), no one on a cancelled centre, and every
 * accessibility need met by a suitable seat.
 */
export async function checkInvariant2(_sys: System, examId: string): Promise<InvariantReport> {
  const db = checkerDb('allocation');
  const dupSeats = await db.query(
    `select seat_id, count(*)::int n from seat_assignments where exam_id = $1 group by 1 having count(*) > 1`,
    [examId],
  );
  invariant(dupSeats.rowCount === 0, `seats assigned twice: ${JSON.stringify(dupSeats.rows.slice(0, 5))}`);

  const over = await db.query(
    `select s.centre_id, s.shift, count(s.id)::int seats, count(a.candidate_id)::int assigned
       from seats s left join seat_assignments a on a.seat_id = s.id
      where s.exam_id = $1
      group by 1, 2 having count(a.candidate_id) > count(s.id)`,
    [examId],
  );
  invariant(over.rowCount === 0, `centre-shifts over capacity: ${JSON.stringify(over.rows.slice(0, 5))}`);

  const misplaced = await db.query(
    `select a.candidate_id, c.status, s.exam_id
       from seat_assignments a
       join seats s on s.id = a.seat_id
       join centres c on c.exam_id = s.exam_id and c.centre_id = s.centre_id
      where a.exam_id = $1 and (c.status = 'CANCELLED' or s.exam_id <> a.exam_id)`,
    [examId],
  );
  invariant(misplaced.rowCount === 0, `candidates on cancelled centres or another exam's seats: ${JSON.stringify(misplaced.rows.slice(0, 5))}`);

  const unsuitable = await db.query(
    `select a.candidate_id, k.needs_scribe, k.needs_ground_floor, s.scribe_room, s.ground_floor
       from seat_assignments a
       join seats s on s.id = a.seat_id
       join candidates k on k.exam_id = a.exam_id and k.candidate_id = a.candidate_id
      where a.exam_id = $1
        and ((k.needs_scribe and not s.scribe_room) or (k.needs_ground_floor and not s.ground_floor))`,
    [examId],
  );
  invariant(unsuitable.rowCount === 0, `accessibility needs not met: ${JSON.stringify(unsuitable.rows.slice(0, 5))}`);

  const totals = await db.query(
    `select (select count(*)::int from seat_assignments where exam_id = $1) assigned,
            (select count(*)::int from seats where exam_id = $1) seats`,
    [examId],
  );
  const t = totals.rows[0];
  return { invariant: '2 (no centre over capacity)', ok: true, detail: `${t.assigned} assigned on ${t.seats} seat rows; no seat twice; accessibility met` };
}

/**
 * Invariant 3: once allocation is committed, every eligible candidate (application
 * submitted AND fee paid or waived, read from those services' own databases) holds exactly
 * one seat, and nobody else holds one.
 */
export async function checkInvariant3(_sys: System, examId: string): Promise<InvariantReport> {
  const alloc = checkerDb('allocation');
  const assigned = await alloc.query<{ candidate_id: string; n: number }>(
    `select candidate_id, count(*)::int n from seat_assignments where exam_id = $1 group by 1`,
    [examId],
  );
  if (assigned.rowCount === 0) {
    return { invariant: '3 (exactly one seat each)', ok: true, detail: 'no allocation committed for this exam' };
  }
  for (const r of assigned.rows) invariant(r.n === 1, `candidate ${r.candidate_id} holds ${r.n} seats`);

  const applied = await checkerDb('application').query<{ candidate_id: string }>(
    `select candidate_id from applications where exam_id = $1`,
    [examId],
  );
  const cleared = await checkerDb('payment').query<{ candidate_id: string }>(
    `select candidate_id from fee_accounts where exam_id = $1 and status in ('PAID', 'WAIVED')`,
    [examId],
  );
  const clearedSet = new Set(cleared.rows.map((r) => r.candidate_id));
  const eligible = new Set(applied.rows.map((r) => r.candidate_id).filter((id) => clearedSet.has(id)));
  const holders = new Set(assigned.rows.map((r) => r.candidate_id));
  const seatless = [...eligible].filter((id) => !holders.has(id));
  const ineligible = [...holders].filter((id) => !eligible.has(id));
  invariant(seatless.length === 0, `${seatless.length} eligible candidates have no seat, e.g. ${seatless.slice(0, 3).join(', ')}`);
  invariant(ineligible.length === 0, `${ineligible.length} ineligible candidates hold seats, e.g. ${ineligible.slice(0, 3).join(', ')}`);
  return { invariant: '3 (exactly one seat each)', ok: true, detail: `${eligible.size} eligible candidates, each with exactly one seat` };
}

let s3: S3Client | undefined;
function s3Client(): S3Client {
  s3 ??= new S3Client({
    endpoint: env.s3Endpoint,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: env.s3AccessKey, secretAccessKey: env.s3SecretKey },
  });
  return s3;
}

async function listKeys(bucket: string, prefix: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let token: string | undefined;
  do {
    const page = await s3Client().send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const o of page.Contents ?? []) if (o.Key) keys.add(o.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

/**
 * Invariant 8 (admit-card part): a replaced card is never valid. At most one current card
 * per candidate; once generation is finished every seat holder (per allocation's own
 * database) has exactly one READY card; every READY card's PDF is in the object store with
 * the recorded checksum; and the store holds no PDFs that no card accounts for.
 */
export async function checkInvariant8(_sys: System, examId: string): Promise<InvariantReport> {
  const cardsDb = checkerDb('admitcard');
  const name = '8 (replaced cards are invalid; cards complete, no duplicates)';
  const counts = await cardsDb.query<{ status: string; n: number }>(
    `select status, count(*)::int n from cards where exam_id = $1 group by 1`,
    [examId],
  );
  if (counts.rowCount === 0) return { invariant: name, ok: true, detail: 'no admit cards for this exam' };
  const by = Object.fromEntries(counts.rows.map((r) => [r.status, r.n])) as Record<string, number>;

  const doubles = await cardsDb.query(
    `select candidate_id, count(*)::int n from cards where exam_id = $1 and status in ('PENDING','READY') group by 1 having count(*) > 1`,
    [examId],
  );
  invariant(doubles.rowCount === 0, `candidates with two current cards: ${JSON.stringify(doubles.rows.slice(0, 5))}`);

  const ready = await cardsDb.query<{ candidate_id: string; object_key: string; sha256: string; version: number }>(
    `select candidate_id, object_key, sha256, version from cards where exam_id = $1 and status = 'READY'`,
    [examId],
  );
  if ((by.PENDING ?? 0) === 0) {
    const seats = await checkerDb('allocation').query<{ candidate_id: string }>(`select candidate_id from seat_assignments where exam_id = $1`, [examId]);
    const holders = new Set(seats.rows.map((r) => r.candidate_id));
    const withCard = new Set(ready.rows.map((r) => r.candidate_id));
    const missing = [...holders].filter((c) => !withCard.has(c));
    const extra = [...withCard].filter((c) => !holders.has(c));
    invariant(missing.length === 0, `${missing.length} seat holders have no ready card, e.g. ${missing.slice(0, 3).join(', ')}`);
    invariant(extra.length === 0, `${extra.length} cards for candidates without a seat`);
  }

  const keys = await listKeys('admit-cards', `${examId}/`);
  const missingObjects = ready.rows.filter((r) => !keys.has(r.object_key));
  invariant(missingObjects.length === 0, `${missingObjects.length} READY cards have no PDF in the object store`);
  const allCards = await cardsDb.query<{ candidate_id: string; version: number }>(`select candidate_id, version from cards where exam_id = $1`, [examId]);
  const known = new Set(allCards.rows.map((r) => `${examId}/${r.candidate_id}/v${r.version}.pdf`));
  const strays = [...keys].filter((k) => !known.has(k));
  invariant(strays.length === 0, `${strays.length} PDFs in the object store belong to no card`);

  // Checksums: a sample of READY cards, compared with what was actually stored.
  const sample = ready.rows.filter((_, i) => i % Math.max(1, Math.floor(ready.rows.length / 100)) === 0);
  for (const r of sample) {
    const head = await s3Client().send(new HeadObjectCommand({ Bucket: 'admit-cards', Key: r.object_key }));
    invariant(head.Metadata?.sha256 === r.sha256, `PDF for ${r.candidate_id} v${r.version} does not match its recorded checksum`);
  }
  return {
    invariant: name,
    ok: true,
    detail: `${by.READY ?? 0} ready, ${by.PENDING ?? 0} pending, ${by.SUPERSEDED ?? 0} superseded; ${keys.size} PDFs stored, ${sample.length} checksums verified`,
  };
}

/**
 * Invariant 4: no answer sheet is lost or scored twice. Every sheet named by a completed
 * batch exists once with the manifest's checksum and its image in the object store; at most
 * one accepted sheet per candidate; exactly one sheet_accepted event per accepted sheet;
 * evaluation holds each accepted sheet once and nothing else; no sheet scored twice in a run.
 */
export async function checkInvariant4(_sys: System, examId: string): Promise<InvariantReport> {
  const name = '4 (no sheet lost or scored twice)';
  const scan = checkerDb('scan');
  const total = await scan.query<{ n: number }>(`select count(*)::int n from sheets where exam_id = $1`, [examId]);
  if (total.rows[0]!.n === 0) return { invariant: name, ok: true, detail: 'no sheets for this exam' };

  const lost = await scan.query(
    `select b.batch_id, l.sheet_id from batches b
       join batch_sheets l on l.exam_id = b.exam_id and l.batch_id = b.batch_id
       left join sheets s on s.exam_id = l.exam_id and s.sheet_id = l.sheet_id and s.sha256 = l.sha256
      where b.exam_id = $1 and b.status = 'COMPLETE' and s.sheet_id is null`,
    [examId],
  );
  invariant(lost.rowCount === 0, `${lost.rowCount} sheets of completed batches are missing, e.g. ${JSON.stringify(lost.rows.slice(0, 3))}`);

  const doubleAccepted = await scan.query(
    `select candidate_id, count(*)::int n from sheets where exam_id = $1 and status = 'ACCEPTED' group by 1 having count(*) > 1`,
    [examId],
  );
  invariant(doubleAccepted.rowCount === 0, `candidates with two accepted sheets: ${JSON.stringify(doubleAccepted.rows.slice(0, 3))}`);

  const images = await scan.query<{ image_key: string }>(`select distinct image_key from sheets where exam_id = $1`, [examId]);
  const stored = await listKeys('sheets', `${examId}/`);
  const missingImages = images.rows.filter((r) => !stored.has(r.image_key));
  invariant(missingImages.length === 0, `${missingImages.length} sheet images missing from the object store`);

  const events = await scan.query<{ aggregate_id: string; n: number }>(
    `select aggregate_id, count(distinct event_id)::int n from outbox where exam_id = $1 and type = 'scan.sheet_accepted' group by 1`,
    [examId],
  );
  const accepted = await scan.query<{ sheet_id: string }>(`select sheet_id from sheets where exam_id = $1 and status = 'ACCEPTED'`, [examId]);
  const acceptedSet = new Set(accepted.rows.map((r) => r.sheet_id));
  for (const e of events.rows) {
    invariant(e.n === 1, `sheet ${e.aggregate_id} was accepted ${e.n} times`);
    invariant(acceptedSet.has(e.aggregate_id), `sheet ${e.aggregate_id} was announced but is not accepted`);
  }
  invariant(events.rowCount === acceptedSet.size, `${acceptedSet.size} accepted sheets but ${events.rowCount} announcements`);

  let evalDetail = '';
  const evalDb = checkerDb('evaluation');
  const hasResponses = await evalDb.query(`select to_regclass('public.responses') is not null ok`);
  if (hasResponses.rows[0].ok) {
    const responses = await evalDb.query<{ sheet_id: string }>(`select sheet_id from responses where exam_id = $1`, [examId]);
    const extra = responses.rows.filter((r) => !acceptedSet.has(r.sheet_id));
    invariant(extra.length === 0, `${extra.length} sheets are in evaluation but not accepted by scan`);
    const doubleScored = await evalDb.query(
      `select run_id, sheet_id, count(*)::int n from sheet_scores where exam_id = $1 group by 1, 2 having count(*) > 1`,
      [examId],
    );
    invariant(doubleScored.rowCount === 0, `sheets scored twice in one run: ${JSON.stringify(doubleScored.rows.slice(0, 3))}`);
    evalDetail = `; ${responses.rowCount} in evaluation`;
  }
  return { invariant: name, ok: true, detail: `${total.rows[0]!.n} sheets, ${acceptedSet.size} accepted, ${stored.size} images stored${evalDetail}` };
}

/**
 * Invariant 5: every mark traces back to its sheet image, the answer-key version and the
 * normalisation that produced it. Walks the chain for every mark of the latest normalisation:
 * normalised mark → scoring run (DONE, key version exists) → sheet score → response (image
 * key + checksum) → scan's sheet (same checksum, ACCEPTED) → image in the object store;
 * and the normalisation file in the object store matches its recorded checksum.
 */
export async function checkInvariant5(_sys: System, examId: string): Promise<InvariantReport> {
  const name = '5 (every mark traces to sheet, key and normalisation)';
  const ev = checkerDb('evaluation');
  const exists = await ev.query(`select to_regclass('public.normalisation_versions') is not null ok`);
  if (!exists.rows[0].ok) return { invariant: name, ok: true, detail: 'no evaluation data' };
  const latest = await ev.query<{ id: string; version_no: number; object_key: string; sha256: string; count: number }>(
    `select id, version_no, object_key, sha256, count from normalisation_versions where exam_id = $1 order by version_no desc limit 1`,
    [examId],
  );
  const v = latest.rows[0];
  if (!v) return { invariant: name, ok: true, detail: 'no marks for this exam' };

  const broken = await ev.query(
    `select m.candidate_id, m.sheet_id,
            r.id is null as no_run, k.id is null as no_key, s.sheet_id is null as no_score, p.sheet_id is null as no_response
       from normalised_marks m
       left join scoring_runs r on r.id = m.run_id and r.status in ('DONE', 'SUPERSEDED')
       left join answer_keys k on k.id = r.key_id
       left join sheet_scores s on s.run_id = m.run_id and s.sheet_id = m.sheet_id and s.candidate_id = m.candidate_id
       left join responses p on p.exam_id = $2 and p.sheet_id = m.sheet_id and p.candidate_id = m.candidate_id
      where m.norm_id = $1 and (r.id is null or k.id is null or s.sheet_id is null or p.sheet_id is null)`,
    [v.id, examId],
  );
  invariant(broken.rowCount === 0, `${broken.rowCount} marks with a broken chain, e.g. ${JSON.stringify(broken.rows.slice(0, 3))}`);
  invariant(Number(v.count) === Number((await ev.query(`select count(*)::int n from normalised_marks where norm_id = $1`, [v.id])).rows[0].n), 'normalisation count differs from its marks');

  const responses = await ev.query<{ sheet_id: string; image_key: string; image_sha256: string }>(
    `select p.sheet_id, p.image_key, p.image_sha256 from normalised_marks m join responses p on p.exam_id = $2 and p.sheet_id = m.sheet_id where m.norm_id = $1`,
    [v.id, examId],
  );
  const scanSheets = await checkerDb('scan').query<{ sheet_id: string; sha256: string; status: string }>(
    `select sheet_id, sha256, status from sheets where exam_id = $1`,
    [examId],
  );
  const bySheet = new Map(scanSheets.rows.map((s) => [s.sheet_id, s]));
  const images = await listKeys('sheets', `${examId}/`);
  for (const r of responses.rows) {
    const s = bySheet.get(r.sheet_id);
    invariant(s && s.sha256 === r.image_sha256 && s.status === 'ACCEPTED', `mark for sheet ${r.sheet_id} does not match scan's accepted sheet`);
    invariant(images.has(r.image_key), `image ${r.image_key} for sheet ${r.sheet_id} is not in the object store`);
  }
  const head = await s3Client().send(new HeadObjectCommand({ Bucket: 'exports', Key: v.object_key }));
  invariant(head.Metadata?.sha256 === v.sha256, `normalisation file ${v.object_key} does not match its checksum`);
  return { invariant: name, ok: true, detail: `${responses.rowCount} marks of normalisation v${v.version_no} traced to sheet images, keys and runs` };
}

/**
 * Invariants 6 and 7: a result is published only when every sheet was scored against the
 * final key, and a published result never changes silently. For every revision: its
 * normalisation used only FINAL-key runs, each run scored exactly the sheets scan accepted
 * for that shift, and the revision's file in the object store still matches its hash.
 */
export async function checkInvariant6(_sys: System, examId: string): Promise<InvariantReport> {
  const name = '6/7 (published only from final keys; revisions immutable)';
  const res = checkerDb('results');
  const ok = await res.query(`select to_regclass('public.revisions') is not null ok`);
  if (!ok.rows[0].ok) return { invariant: name, ok: true, detail: 'no results data' };
  const revs = await res.query<{ rev_no: number; norm_version_id: string; content_hash: string; object_key: string; status: string }>(
    `select rev_no, norm_version_id, content_hash, object_key, status from revisions where exam_id = $1 order by rev_no`,
    [examId],
  );
  if (revs.rowCount === 0) return { invariant: name, ok: true, detail: 'no revisions for this exam' };
  const ev = checkerDb('evaluation');
  const accepted = await checkerDb('scan').query<{ shift: number; n: number }>(
    `select shift, count(*)::int n from sheets where exam_id = $1 and status = 'ACCEPTED' group by 1`,
    [examId],
  );
  const acceptedByShift = new Map(accepted.rows.map((r) => [r.shift, r.n]));
  for (const r of revs.rows) {
    const norm = await ev.query<{ all_final: boolean; run_ids: string[] }>(`select all_final, run_ids from normalisation_versions where id = $1`, [r.norm_version_id]);
    invariant(norm.rows[0]?.all_final, `revision ${r.rev_no} uses a normalisation with a provisional key`);
    const runs = await ev.query<{ shift: number; key_stage: string; n: number }>(
      `select r.shift, r.key_stage, (select count(*)::int from sheet_scores s where s.run_id = r.id) n from scoring_runs r where r.id = any($1::uuid[])`,
      [norm.rows[0]!.run_ids],
    );
    for (const run of runs.rows) {
      invariant(run.key_stage === 'FINAL', `revision ${r.rev_no}: shift ${run.shift} scored against a ${run.key_stage} key`);
      invariant(run.n === (acceptedByShift.get(run.shift) ?? 0), `revision ${r.rev_no}: shift ${run.shift} has ${run.n} scores for ${acceptedByShift.get(run.shift)} accepted sheets`);
    }
    const head = await s3Client().send(new HeadObjectCommand({ Bucket: 'exports', Key: r.object_key }));
    invariant(head.Metadata?.sha256 === r.content_hash, `revision ${r.rev_no}'s file no longer matches its hash`);
  }
  return { invariant: name, ok: true, detail: `${revs.rowCount} revisions, each from FINAL keys with every accepted sheet scored; files match their hashes` };
}

interface HandsetView {
  received: number;
  sends: number;
  dropped: number;
}

/**
 * Invariant 9: every candidate in a published result is notified on at least one channel,
 * and nobody gets the same notification twice on the same channel. "Reached" and
 * "twice" are judged by the vendor simulators' handset logs (what phones actually got),
 * not by our own delivery table.
 */
export async function checkInvariant9(sys: System, examId: string): Promise<InvariantReport> {
  const name = '9 (every candidate notified, never twice on a channel)';
  const res = checkerDb('results');
  const published = await res.query<{ rev_no: number; count: number }>(`select rev_no, count from revisions where exam_id = $1 and status = 'PUBLISHED' order by rev_no`, [examId]);
  if (published.rowCount === 0) return { invariant: name, ok: true, detail: 'no published result for this exam' };
  const db = checkerDb('notification');
  // Delivery is eventual (receipts, then fallbacks): wait until nothing is pending, up to a limit.
  const deadline = Date.now() + 300_000;
  for (;;) {
    const p = await db.query<{ n: number }>(`select count(*)::int n from notifications where exam_id = $1 and status = 'PENDING'`, [examId]);
    const planned = await db.query<{ n: number }>(`select count(*)::int n from result_revisions where exam_id = $1 and planned_at is not null`, [examId]);
    if (p.rows[0]!.n === 0 && planned.rows[0]!.n >= published.rowCount!) break;
    invariant(Date.now() < deadline, `${p.rows[0]!.n} notifications still pending after 5 minutes`);
    await new Promise((r) => setTimeout(r, 2_000));
  }
  const first = published.rows[0]!;
  const notes = await db.query<{ id: string; candidate_id: string; status: string }>(
    `select id, candidate_id, status from notifications where exam_id = $1 and dedupe_key like $2`,
    [examId, `result:${examId}:rev${first.rev_no}:%`],
  );
  invariant(notes.rowCount === first.count, `revision ${first.rev_no} has ${first.count} candidates but ${notes.rowCount} result notifications`);
  invariant(new Set(notes.rows.map((n) => n.candidate_id)).size === notes.rowCount, 'a candidate has two notifications for the same revision');
  const allNotes = await db.query<{ id: string }>(`select id from notifications where exam_id = $1`, [examId]);
  const tags = allNotes.rows.map((n) => n.id);
  const sms = expectOk(await sys.vendor<Record<string, HandsetView>>('sms', 'POST', '/control/handset', { tags }));
  const wa = expectOk(await sys.vendor<Record<string, HandsetView>>('whatsapp', 'POST', '/control/handset', { tags }));
  const twice = tags.filter((t) => (sms[t]?.received ?? 0) > 1 || (wa[t]?.received ?? 0) > 1 || (sms[t]?.sends ?? 0) > 1 || (wa[t]?.sends ?? 0) > 1);
  invariant(twice.length === 0, `${twice.length} notifications were sent twice on one channel, e.g. ${twice.slice(0, 3).join(', ')}`);
  const unreached = notes.rows.filter((n) => (sms[n.id]?.received ?? 0) + (wa[n.id]?.received ?? 0) === 0);
  invariant(unreached.length === 0, `${unreached.length} candidates never received their result notification on any channel`);
  const claimed = notes.rows.filter((n) => n.status !== 'DELIVERED');
  invariant(claimed.length === 0, `${claimed.length} notifications are not marked delivered although phones got them`);
  const dropped = notes.rows.filter((n) => (sms[n.id]?.dropped ?? 0) > 0).length;
  return { invariant: name, ok: true, detail: `${notes.rowCount} candidates reached; ${dropped} silently dropped SMS were caught and re-sent on WhatsApp; no duplicates on any channel` };
}

function expectOk<T>(r: { status: number; body: T }): T {
  invariant(r.status === 200, `vendor simulator answered ${r.status}`);
  return r.body;
}
