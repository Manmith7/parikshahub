import { HubClient, prepareSheet } from '@ph/sim-scanning-hub';
import type { Option } from '@ph/omr';
import { expectStatus } from '../http.ts';
import type { Scenario } from '../scenario.ts';
import { type RosterRow, allocatedExam, candidateMarks, closeShifts, hubToken, markAttendance, randomKey, scanRoster, scanSummary, sheetIdOf } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface Alert {
  code: string;
  source: string;
  message: string;
  details: { sheetId?: string; examId?: string } | null;
}
interface Queue {
  name: string;
  messages: number;
}

/**
 * Scenario 16: a corrupt sheet image enters the queue at the head of a hub's batch. It is
 * marked CORRUPT and acknowledged (never retried forever, never dead-lettered into a pile),
 * every sheet behind it is read and accepted, and an operator alert names the sheet. The hub
 * then rescans the sheet under a new id, it is accepted, and the shift can close.
 */
export const s16: Scenario = {
  id: '16',
  title: 'A corrupt sheet image blocks nothing behind it, and someone is told',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    const { eligible } = await allocatedExam(sys, examId, random, 1_200);
    const roster = await scanRoster(sys, examId, eligible);
    await markAttendance(sys, examId, roster);
    const truth: Record<number, string> = { 1: randomKey(random), 2: randomKey(random), 3: randomKey(random) };
    const marks = new Map<string, Option[][]>();
    for (const s of [1, 2, 3]) for (const [roll, m] of candidateMarks(random, truth[s]!, roster.filter((r) => r.shift === s).map((r) => r.rollNumber))) marks.set(roll, m);

    // The busiest district uploads first, with the corrupt image at the head of its batch.
    const byDistrict = new Map<string, RosterRow[]>();
    for (const r of roster) byDistrict.set(r.district, [...(byDistrict.get(r.district) ?? []), r]);
    const [district, rows] = [...byDistrict].sort((a, b) => b[1].length - a[1].length)[0]!;
    const victim = rows[0]!;
    const hub = Number(district.slice(1));
    const client = new HubClient({ baseUrl: sys.gateway, token: await hubToken(sys, hub) });
    const sheets = rows.map((r, i) =>
      prepareSheet({ sheetId: sheetIdOf(r), rollNumber: r.rollNumber, centreId: r.centreId, shift: r.shift, marks: marks.get(r.rollNumber)!, corrupt: i === 0 }),
    );
    const started = Date.now();
    await client.upload(examId, `H${district.slice(1)}-${examId}`, sheets);
    const first = await client.complete(examId, `H${district.slice(1)}-${examId}`);
    invariant(first.status === 200, `batch with the corrupt sheet did not complete: ${first.status}`);
    // ...and every other hub uploads normally.
    for (const [d, rs] of byDistrict) {
      if (d === district) continue;
      const c = new HubClient({ baseUrl: sys.gateway, token: await hubToken(sys, Number(d.slice(1))) });
      const batch = `H${d.slice(1)}-${examId}`;
      await c.upload(examId, batch, rs.map((r: RosterRow) => prepareSheet({ sheetId: sheetIdOf(r), rollNumber: r.rollNumber, centreId: r.centreId, shift: r.shift, marks: marks.get(r.rollNumber)! })));
      const done = await c.complete(examId, batch);
      invariant(done.status === 200, `hub ${d} batch did not complete: ${done.status}`);
    }

    const summary = await waitFor(
      'every good sheet accepted and the corrupt one set aside',
      async () => {
        const s = await scanSummary(sys, examId);
        return s.byStatus.ACCEPTED === eligible - 1 && s.byStatus.CORRUPT === 1 ? s : undefined;
      },
      { timeoutMs: 300_000, intervalMs: 1_000 },
    );
    log('corrupt sheet set aside; everything behind it accepted', { seconds: Math.round((Date.now() - started) / 1000), byStatus: summary.byStatus });

    const alert = await waitFor('operator alerted', async () => {
      const list = expectStatus(await sys.api<Alert[]>('GET', '/api/notification/alerts?open=true', { token: admin }), 200);
      return list.find((a) => a.code === 'SHEET_CORRUPT' && JSON.stringify(a.details ?? {}).includes(sheetIdOf(victim)));
    }, { timeoutMs: 60_000 });
    const queues = expectStatus(await sys.api<Queue[]>('GET', '/api/admin/queues', { token: admin }), 200);
    const dlq = queues.find((q) => q.name === 'scan.read.dlq');
    invariant((dlq?.messages ?? 0) === 0, `scan.read.dlq holds ${dlq?.messages} messages: the corrupt sheet went round in retries`);

    // The candidate still needs a mark: the hub rescans the paper sheet, under a new sheet id.
    const rescan = prepareSheet({ sheetId: `${sheetIdOf(victim)}-rescan`, rollNumber: victim.rollNumber, centreId: victim.centreId, shift: victim.shift, marks: marks.get(victim.rollNumber)! });
    const batch = `H${district.slice(1)}-${examId}-rescan`;
    await client.upload(examId, batch, [rescan]);
    const again = await client.complete(examId, batch);
    invariant(again.status === 200, `rescan batch did not complete: ${again.status}`);
    await waitFor('rescanned sheet accepted', async () => (await scanSummary(sys, examId)).byStatus.ACCEPTED === eligible, { timeoutMs: 60_000, intervalMs: 1_000 });
    await closeShifts(sys, examId);
    log('operator alerted; rescan accepted; shifts closed', { alert: alert.message });
  },
};
