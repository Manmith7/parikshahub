import type { Scenario } from '../scenario.ts';
import { checkerDb } from '../checker.ts';
import { examWithFinalMarks, scaledApplicants } from '../setup.ts';
import { invariant, waitFor } from '../util.ts';

interface Summary {
  notifications: { kind: string; status: string; via: string | null; count: number }[];
  deliveries: { channel: string; status: string; count: number }[];
  revisions: { revNo: number; planned: number | null }[];
}
interface VendorControl {
  stats: { accepted: number; throttled: number; delivered: number; dropped: number; failed: number };
}

/**
 * Scenario 13: result notifications through an SMS vendor limited to 100 messages a second
 * that silently drops 2% (and, here, also answers 1% of sends too slowly, so our client
 * times out without knowing whether they went). Candidates whose SMS never produced a
 * receipt are found and reached on WhatsApp, the SMS rate is never exceeded, and no phone
 * gets the same notification twice on a channel (invariant 9, checked from the vendors'
 * handset logs after the run).
 */
export const s13: Scenario = {
  id: '13',
  title: 'Result SMS via a 100/s vendor that silently drops 2%: the unreached are found and reached another way, nobody twice',
  async run({ sys, random, examId, log }) {
    const admin = await sys.admin();
    await sys.vendor('sms', 'POST', '/control/reset');
    await sys.vendor('whatsapp', 'POST', '/control/reset');
    await sys.vendor('sms', 'POST', '/control', { dropRate: 0.02, slowRate: 0.01, slowMs: 8_000, seed: Math.floor(random() * 1e9) });
    const before = { sms: (await sys.vendor<VendorControl>('sms', 'GET', '/control')).body.stats, wa: (await sys.vendor<VendorControl>('whatsapp', 'GET', '/control')).body.stats };
    try {
      const n = Math.max(1_500, Math.round(scaledApplicants() / 2));
      const exam = await examWithFinalMarks(sys, examId, random, n);
      log('final marks ready', { candidates: exam.eligible });

      const now = Date.parse((await sys.setClock(examId, { advanceMs: 0 })).now);
      const publishAt = new Date(now + 2 * 60_000).toISOString();
      await waitFor('result staged', async () => (await sys.api('POST', `/api/results/admin/exams/${examId}/results/revisions`, { token: admin, body: { publishAt, reason: 'Final result' } })).status === 201, {
        timeoutMs: 120_000,
        intervalMs: 2_000,
      });
      await sys.setClock(examId, { now: publishAt });
      const t0 = Date.now();

      const summary = () => sys.api<Summary>('GET', `/api/notification/admin/exams/${examId}/notifications/summary`, { token: admin }).then((r) => r.body);
      await waitFor('notifications planned', async () => (await summary()).revisions.some((r) => r.planned === exam.eligible), { timeoutMs: 180_000, intervalMs: 1_000 });
      const settled = await waitFor(
        'every notification delivered or given up',
        async () => {
          const s = await summary();
          return s.notifications.every((x) => x.status !== 'PENDING') ? s : undefined;
        },
        { timeoutMs: 900_000, intervalMs: 2_000 },
      );
      const seconds = Math.round((Date.now() - t0) / 1000);
      const count = (channel: string, status: string) => settled.deliveries.find((d) => d.channel === channel && d.status === status)?.count ?? 0;
      const sms = (await sys.vendor<VendorControl>('sms', 'GET', '/control')).body.stats;
      const wa = (await sys.vendor<VendorControl>('whatsapp', 'GET', '/control')).body.stats;
      const dropped = sms.dropped - before.sms.dropped;
      log('notifications settled', {
        seconds,
        byStatus: settled.notifications,
        deliveries: settled.deliveries,
        smsVendor: { accepted: sms.accepted - before.sms.accepted, dropped, throttled: sms.throttled - before.sms.throttled },
        whatsappVendor: { accepted: wa.accepted - before.wa.accepted, failed: wa.failed - before.wa.failed },
      });

      const unreached = settled.notifications.filter((x) => x.status === 'UNREACHED').reduce((a, x) => a + x.count, 0);
      invariant(unreached === 0, `${unreached} candidates were reached on neither channel`);
      invariant(dropped > 0, 'the SMS vendor dropped nothing, so the scenario proved nothing; raise the scale');
      invariant(count('SMS', 'EXPIRED') >= dropped, `${dropped} SMS were dropped but only ${count('SMS', 'EXPIRED')} were noticed`);
      invariant(count('WHATSAPP', 'DELIVERED') >= count('SMS', 'EXPIRED'), 'not every lost SMS was followed by a WhatsApp delivery');

      // The global rate limit held: the vendor refuses anything over 100 in a second, and refused nothing.
      const throttled = sms.throttled - before.sms.throttled;
      invariant(throttled === 0, `the SMS vendor refused ${throttled} sends for exceeding 100 a second`);
      const perSecond = await checkerDb('notification').query<{ n: number }>(
        `select count(*)::int n from deliveries where exam_id = $1 and channel = 'SMS' and sending_at is not null group by date_trunc('second', sending_at) order by 1 desc limit 1`,
        [examId],
      );
      const peak = perSecond.rows[0]?.n ?? 0;
      log('lost SMS caught and re-sent on WhatsApp; SMS rate held', { dropped, expired: count('SMS', 'EXPIRED'), peakSmsPerSecond: peak });
    } finally {
      await sys.vendor('sms', 'POST', '/control/reset');
    }
  },
};
