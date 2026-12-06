import { checkerDb } from '../checker.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { allocatedExam, cardProgress, centresFor, releaseCards, scaledApplicants, waitSeatHolders } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface Placement {
  candidate_id: string;
  seat_id: string;
  version: number;
  centre_id: string;
  shift: number;
}
interface CardRow {
  version: number;
  status: string;
  verifyUrl: string;
}
interface Cancel {
  moved: number;
  alreadyCancelled: boolean;
  activated: string[];
  byShift: Record<string, number>;
  byPreference: Record<string, number>;
}
interface HandsetView {
  received: number;
  sends: number;
}

/**
 * Scenario 3: the busiest centre cancels after admit cards went out. Its candidates are moved
 * (same shift, by the allocation rules, onto free seats and the district's standby centre);
 * nobody else's seat or card changes; the moved candidates' cards are reissued ahead of any
 * bulk work, their old cards' QR codes say REPLACED, and each is notified once (judged by the
 * vendor simulators' handset logs).
 */
export const s03: Scenario = {
  id: '3',
  title: 'A centre cancels: only its candidates move, cards reissued, old cards invalid, each notified once',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    // A big centre in D01 (300 seats a shift, 900 candidates at full scale) and a standby of the same size.
    const n = Math.max(3_000, scaledApplicants());
    const big = Math.max(30, Math.round(300 * Math.min(1, n / 9_000)));
    const layout = centresFor(n).map((c) =>
      c.centreId === 'D01-C01' || c.centreId === 'D01-SB' ? { ...c, seatsPerShift: big, groundFloorSeats: Math.ceil(big / 10), scribeSeats: 2 } : c,
    );
    const { eligible } = await allocatedExam(sys, examId, random, n, {
      layout,
      // Enough applicants want D01 first to fill it.
      shapeApps: (apps) => {
        for (const a of apps.slice(0, Math.round(big * 3.4))) a.districtPrefs = ['D01', ...a.districtPrefs.filter((d) => d !== 'D01')].slice(0, 3);
      },
    });
    await waitSeatHolders(sys, examId, eligible);
    await releaseCards(sys, examId);
    await waitFor('admit cards generated', async () => {
      const p = await cardProgress(sys, examId);
      return p.pending === 0 && p.ready === eligible;
    }, { timeoutMs: 600_000, intervalMs: 1_000 });

    const placements = async () =>
      new Map(
        (
          await checkerDb('allocation').query<Placement>(
            `select a.candidate_id, a.seat_id::text, a.version, s.centre_id, s.shift from seat_assignments a join seats s on s.id = a.seat_id where a.exam_id = $1`,
            [examId],
          )
        ).rows.map((r) => [r.candidate_id, r]),
      );
    const before = await placements();
    const load = new Map<string, number>();
    for (const p of before.values()) load.set(p.centre_id, (load.get(p.centre_id) ?? 0) + 1);
    const [centreId, size] = [...load].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]!;
    const victims = [...before.values()].filter((p) => p.centre_id === centreId).map((p) => p.candidate_id);
    log('cards out; cancelling the busiest centre', { centreId, candidates: size, examCandidates: eligible });

    const started = Date.now();
    const out = expectStatus(await sys.api<Cancel>('POST', `/api/allocation/admin/exams/${examId}/centres/${centreId}/cancel`, { token: admin }), 200);
    invariant(out.moved === victims.length, `moved ${out.moved} of ${victims.length}`);
    const again = expectStatus(await sys.api<Cancel>('POST', `/api/allocation/admin/exams/${examId}/centres/${centreId}/cancel`, { token: admin }), 200);
    invariant(again.alreadyCancelled && again.moved === 0, 'cancelling twice moved people again');

    // Only the centre's candidates moved, each within their shift, to a live centre.
    const after = await placements();
    let disturbed = 0;
    for (const [id, p] of before) {
      const q = after.get(id)!;
      if (p.centre_id === centreId) {
        invariant(q.centre_id !== centreId && q.shift === p.shift && q.version === p.version + 1, `candidate ${id} was not moved correctly`);
      } else if (q.seat_id !== p.seat_id || q.version !== p.version) disturbed++;
    }
    invariant(disturbed === 0, `${disturbed} candidates who did not need to move were moved`);

    // Reissued cards, urgent: every moved candidate has a READY v2 and a SUPERSEDED v1.
    const cards = checkerDb('admitcard');
    await waitFor('replacement cards ready', async () => {
      const r = await cards.query<{ n: number }>(`select count(*)::int n from cards where exam_id = $1 and candidate_id = any($2::uuid[]) and version = 2 and status = 'READY'`, [examId, victims]);
      return r.rows[0]!.n === victims.length;
    }, { timeoutMs: 300_000, intervalMs: 500 });
    const reissueSeconds = (Date.now() - started) / 1000;
    const others = await cards.query<{ n: number }>(`select count(*)::int n from cards where exam_id = $1 and not (candidate_id = any($2::uuid[])) and version > 1`, [examId, victims]);
    invariant(others.rows[0]!.n === 0, `${others.rows[0]!.n} candidates who did not move got a new card`);

    // Old QR codes say REPLACED, new ones VALID (a sample, through the public check).
    for (const id of victims.slice(0, 10)) {
      const list = expectStatus(await sys.api<CardRow[]>('GET', `/api/admitcard/admin/exams/${examId}/candidates/${id}/admitcards`, { token: admin }), 200);
      const status = async (url: string) => (await sys.api<{ status: string }>('GET', `/api/admitcard/public${new URL(url).pathname}`)).body.status;
      invariant((await status(list.find((c) => c.version === 1)!.verifyUrl)) === 'INVALID_REPLACED', `old card of ${id} still verifies`);
      invariant((await status(list.find((c) => c.version === 2)!.verifyUrl)) === 'VALID', `new card of ${id} does not verify`);
    }

    // Each moved candidate notified once.
    const notes = checkerDb('notification');
    const tags = await waitFor('reissue notifications delivered', async () => {
      const r = await notes.query<{ id: string; status: string }>(`select id, status from notifications where exam_id = $1 and kind = 'ADMIT_CARD_REISSUED'`, [examId]);
      return r.rowCount === victims.length && r.rows.every((x) => x.status !== 'PENDING') ? r.rows : undefined;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });
    const ids = tags.map((t) => t.id);
    const sms = expectStatus(await sys.vendor<Record<string, HandsetView>>('sms', 'POST', '/control/handset', { tags: ids }), 200);
    const wa = expectStatus(await sys.vendor<Record<string, HandsetView>>('whatsapp', 'POST', '/control/handset', { tags: ids }), 200);
    const received = ids.map((t) => ({ sms: sms[t]?.received ?? 0, wa: wa[t]?.received ?? 0 }));
    invariant(received.every((r) => r.sms <= 1 && r.wa <= 1), 'a candidate got the same notification twice on one channel');
    invariant(received.every((r) => r.sms + r.wa >= 1), 'a moved candidate was never told');
    log('only the cancelled centre moved; cards reissued; old QR invalid; each told once', {
      moved: out.moved,
      activatedStandby: out.activated,
      byPreference: out.byPreference,
      reissueSeconds: Math.round(reissueSeconds * 10) / 10,
      toldOnTwoChannels: received.filter((r) => r.sms + r.wa > 1).length,
    });
  },
};
