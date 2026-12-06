import { checkerDb } from '../checker.ts';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { allocatedExam, cardProgress, releaseCards, scaledApplicants, waitSeatHolders } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface QueueRow {
  name: string;
  messages: number;
  consumers: number;
}

const TYPE = 'allocation.seat_assignment_changed';

/**
 * Scenario 17: one event type changes shape (seat_assignment_changed v2 replaced `urgent`
 * with `priority`) and services on the old and new versions run side by side. Needs the
 * stack started with compose.mixed-versions.yml, which pins two processes to v1:
 *   - allocation-worker, an old PRODUCER: the bulk allocation is published as v1 only, so
 *     the new admit-card service must upcast it;
 *   - scan, an old CONSUMER: it reads only v1, while the new allocation api publishes the
 *     centre-cancellation moves as v1 and v2 under one event id.
 * Nothing may break: every candidate is on the scan roster with the right seat, admit cards
 * are generated and reissued, nothing is dead-lettered, and each consumer applied each event
 * once whichever copy arrived first.
 */
export const s17: Scenario = {
  id: '17',
  title: 'An event changes shape: old and new versions of producers and consumers run side by side',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const queues = async () => expectStatus(await sys.api<QueueRow[]>('GET', '/api/admin/queues', { token: admin }), 200);
    const q = (rows: QueueRow[], name: string) => rows.find((r) => r.name === name);
    const before = await queues();
    const scanV1 = q(before, `scan.${TYPE}.v1`);
    const scanV2 = q(before, `scan.${TYPE}.v2`);
    const cardV2 = q(before, `admitcard.${TYPE}.v2`);
    invariant(
      scanV1 && scanV1.consumers > 0 && scanV2 && scanV2.consumers === 0 && cardV2 && cardV2.consumers > 0,
      'the stack is not in mixed-version mode: start it with  docker compose -f docker-compose.yml -f compose.mixed-versions.yml up -d allocation-worker scan',
    );
    const dlqBefore = new Map(before.filter((r) => r.name.endsWith('.dlq')).map((r) => [r.name, r.messages]));
    const scanV2Before = scanV2.messages;

    // Old producer: the bulk allocation (run by the pinned worker) goes out as v1 only.
    const n = Math.max(900, Math.round(scaledApplicants() / 3));
    const { eligible } = await allocatedExam(sys, examId, random, n);
    await waitSeatHolders(sys, examId, eligible);
    const alloc = checkerDb('allocation');
    const versionsPerEvent = async () =>
      (
        await alloc.query<{ versions: string; n: number }>(
          `select versions, count(*)::int n from (select event_id, string_agg(version::text, ',' order by version) versions from outbox where exam_id = $1 and type = $2 group by event_id) e group by versions`,
          [examId, TYPE],
        )
      ).rows;
    const bulk = await versionsPerEvent();
    invariant(bulk.length === 1 && bulk[0]!.versions === '1' && bulk[0]!.n === eligible, `old producer should publish v1 only: ${JSON.stringify(bulk)}`);

    // New consumer upcasts them: admit cards for everyone.
    await releaseCards(sys, examId);
    await waitFor('admit cards generated from v1 events', async () => {
      const p = await cardProgress(sys, examId);
      return p.pending === 0 && p.ready === eligible;
    }, { timeoutMs: 600_000, intervalMs: 1_000 });

    // New producer: a centre cancellation publishes each move as v1 and v2 (one event id).
    const roster = await alloc.query<{ centre_id: string; n: number }>(
      `select s.centre_id, count(*)::int n from seat_assignments a join seats s on s.id = a.seat_id where a.exam_id = $1 group by 1 order by 2 desc, 1 limit 1`,
      [examId],
    );
    const centreId = roster.rows[0]!.centre_id;
    const out = expectStatus(await sys.api<{ moved: number }>('POST', `/api/allocation/admin/exams/${examId}/centres/${centreId}/cancel`, { token: admin }), 200);
    const after = await versionsPerEvent();
    invariant(after.find((r) => r.versions === '1,2')?.n === out.moved, `new producer should publish v1+v2 for each of ${out.moved} moves: ${JSON.stringify(after)}`);

    // Old consumer (scan, v1 only) and new consumer (admitcard) both apply every move once.
    const scan = checkerDb('scan');
    await waitFor('scan roster follows the moves', async () => {
      const r = await scan.query<{ n: number }>(`select count(*)::int n from roster where exam_id = $1 and centre_id = $2`, [examId, centreId]);
      return r.rows[0]!.n === 0;
    }, { timeoutMs: 120_000, intervalMs: 1_000 });
    await waitFor('moved candidates\' cards reissued', async () => {
      const r = await checkerDb('admitcard').query<{ n: number }>(`select count(*)::int n from cards where exam_id = $1 and version = 2 and status = 'READY'`, [examId]);
      return r.rows[0]!.n === out.moved;
    }, { timeoutMs: 300_000, intervalMs: 1_000 });

    const applied = async (db: string, consumer: string) =>
      (
        await checkerDb(db).query<{ version: number; n: number }>(
          `select version, count(*)::int n from inbox where consumer = $1 and exam_id = $2 and type = $3 group by 1 order by 1`,
          [consumer, examId, TYPE],
        )
      ).rows;
    const scanApplied = await applied('scan', 'scan');
    const cardApplied = await applied('admitcard', 'admitcard');
    const total = (rows: { n: number }[]) => rows.reduce((a, r) => a + r.n, 0);
    invariant(scanApplied.every((r) => r.version === 1) && total(scanApplied) === eligible + out.moved, `scan applied ${JSON.stringify(scanApplied)}`);
    invariant(total(cardApplied) === eligible + out.moved, `admitcard applied ${JSON.stringify(cardApplied)} for ${eligible + out.moved} events`);

    // Nothing dead-lettered; the v2 copies for the old consumer wait for its upgrade.
    // Queue depths come from the broker's management stats, which refresh every few seconds.
    let end = await queues();
    let waiting = 0;
    await waitFor('v2 copies visible on scan\'s v2 queue', async () => {
      end = await queues();
      waiting = (q(end, `scan.${TYPE}.v2`)?.messages ?? 0) - scanV2Before;
      return waiting >= out.moved;
    }, { timeoutMs: 30_000, intervalMs: 1_000 }).catch(() => undefined);
    const newDlq = end.filter((r) => r.name.endsWith('.dlq') && r.messages > (dlqBefore.get(r.name) ?? 0));
    invariant(newDlq.length === 0, `messages dead-lettered: ${JSON.stringify(newDlq)}`);
    invariant(waiting === out.moved, `scan's v2 queue should hold the ${out.moved} new copies, holds ${waiting}`);

    log('old and new versions side by side; nothing broke', {
      candidates: eligible,
      bulkEventsV1Only: eligible,
      movesPublishedV1andV2: out.moved,
      scanAppliedVersions: scanApplied,
      admitcardAppliedVersions: cardApplied,
      v2CopiesWaitingForScanUpgrade: waiting,
    });
  },
};
