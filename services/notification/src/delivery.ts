import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { type ServiceContext, type Tx, enqueueJobs, logger, requireDb, uuidv7 } from '@ph/common';
import { deliveries, notifications } from './db/schema.ts';

export type Channel = 'SMS' | 'WHATSAPP';

export interface Settings {
  vendors: Record<Channel, { url: string; apiKey: string; webhookSecret: string }>;
  /** Global SMS send rate across every worker (the vendor's limit is 100/s). */
  smsRatePerSecond: number;
  /** Result-day target: everyone notified within this many seconds of publication. */
  notifyWindowSeconds: number;
  /** How long to wait for a delivery receipt before treating a send as lost. */
  receiptTimeoutSeconds: Record<Channel, number>;
  vendorTimeoutMs: number;
  publicBaseUrl: string;
}

export interface NotificationInput {
  examId: string;
  candidateId: string;
  kind: 'ADMIT_CARD_REISSUED' | 'RESULT_PUBLISHED' | 'RESULT_REVISED';
  dedupeKey: string;
  /** What the message says; also kept so a fallback channel can say the same thing. */
  payload: Record<string, unknown>;
  phone: string;
  whatsappOptIn: boolean;
}

const QUEUE: Record<Channel, 'notify.sms' | 'notify.whatsapp'> = { SMS: 'notify.sms', WHATSAPP: 'notify.whatsapp' };
const CHUNK = 200;
const other = (c: Channel): Channel => (c === 'SMS' ? 'WHATSAPP' : 'SMS');

/** The text of a notification on a channel. Short on SMS; a little fuller on WhatsApp. */
export function messageBody(kind: NotificationInput['kind'], p: Record<string, unknown>, channel: Channel, publicBaseUrl: string): string {
  const exam = String(p.examId ?? '');
  if (kind === 'ADMIT_CARD_REISSUED') {
    return `ParikshaHub ${exam}: admit card v${p.version} has been issued (${String(p.reason).toLowerCase().replace(/_/g, ' ')}). Your earlier card is no longer valid. Download: ${publicBaseUrl}/candidate`;
  }
  const head = kind === 'RESULT_REVISED' ? `your result was revised (revision ${p.revNo}: ${p.reason}).` : 'results are out.';
  const line = `Roll ${p.rollNumber}: rank ${p.rank} of ${p.of}, normalised marks ${p.normalised}.`;
  return channel === 'SMS'
    ? `ParikshaHub ${exam}: ${head} ${line} ${publicBaseUrl}/results`
    : `*ParikshaHub ${exam}*\nDear ${p.name}, ${head}\n${line}\nRaw marks ${p.raw}. Full result: ${publicBaseUrl}/results`;
}

/**
 * Which channel goes first. WhatsApp for those who opted in. SMS for the rest, but only as
 * many as the SMS vendor can send inside the result-day window (100/s × 30 min ≈ 1.8 lakh);
 * beyond that, WhatsApp first too. Whatever goes first, the other channel is the fallback.
 */
export function firstChannel(optIn: boolean, smsBudget: { left: number }): Channel {
  if (optIn) return 'WHATSAPP';
  if (smsBudget.left > 0) {
    smsBudget.left--;
    return 'SMS';
  }
  return 'WHATSAPP';
}

/**
 * Create notifications (once each, by dedupe key) and their first delivery, and queue the
 * sends in chunks. Runs inside the caller's transaction, so the jobs exist iff the rows do.
 */
export async function planNotifications(tx: Tx, settings: Settings, items: readonly NotificationInput[]): Promise<number> {
  if (items.length === 0) return 0;
  const open = await tx.execute(sql`select count(*)::int as n from deliveries where channel = 'SMS' and status in ('QUEUED','SENDING')`);
  const smsBudget = { left: Math.floor(settings.smsRatePerSecond * settings.notifyWindowSeconds * 0.9) - (open.rows[0] as { n: number }).n };
  let created = 0;
  for (let i = 0; i < items.length; i += 2_000) {
    const slice = items.slice(i, i + 2_000);
    const rows = await tx
      .insert(notifications)
      .values(slice.map((it) => ({ id: uuidv7(), examId: it.examId, candidateId: it.candidateId, kind: it.kind, dedupeKey: it.dedupeKey, payload: it.payload })))
      .onConflictDoNothing({ target: notifications.dedupeKey })
      .returning({ id: notifications.id, dedupeKey: notifications.dedupeKey });
    if (rows.length === 0) continue;
    const byKey = new Map(slice.map((it) => [it.dedupeKey, it]));
    const sends = rows.map((r) => {
      const it = byKey.get(r.dedupeKey)!;
      const channel = firstChannel(it.whatsappOptIn, smsBudget);
      return { id: uuidv7(), notificationId: r.id, examId: it.examId, channel, status: 'QUEUED' as const, to: it.phone, body: messageBody(it.kind, it.payload, channel, settings.publicBaseUrl) };
    });
    await tx.insert(deliveries).values(sends);
    await queueSends(tx, sends);
    created += rows.length;
  }
  return created;
}

async function queueSends(tx: Tx, sends: readonly { id: string; channel: Channel; examId: string }[]): Promise<void> {
  const jobs = [];
  for (const channel of ['SMS', 'WHATSAPP'] as const) {
    const ids = sends.filter((s) => s.channel === channel);
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      jobs.push({ queue: QUEUE[channel], examId: chunk[0]!.examId, payload: { deliveryIds: chunk.map((s) => s.id) } });
    }
  }
  await enqueueJobs(tx, jobs);
}

// ---------------------------------------------------------------- sending

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Global SMS rate, shared by every worker replica: sends are given evenly spaced slots
 * (one every 1000/rate ms, on Redis's own clock), so no one-second window, however it is
 * aligned, sees more than the rate plus the jitter between taking a slot and reaching the
 * vendor. A fixed per-second counter is not enough: two bursts either side of a boundary
 * can double the rate inside the vendor's window.
 */
const SMS_SLOT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + tonumber(t[2]) / 1000
local nxt = tonumber(redis.call('GET', KEYS[1]) or '0')
local slot = math.max(now, nxt)
redis.call('SET', KEYS[1], tostring(slot + tonumber(ARGV[1])), 'PX', 60000)
return tostring(slot - now)`;

async function takeSmsToken(svc: ServiceContext, perSecond: number): Promise<void> {
  const waitMs = Number(await svc.redis.eval(SMS_SLOT, 1, 'rl:sms:next', String(1000 / perSecond)));
  if (waitMs > 0) await sleep(waitMs);
}

type SendOutcome = { kind: 'accepted'; messageId: string } | { kind: 'throttled' | 'unavailable' } | { kind: 'rejected'; error: string } | { kind: 'unknown'; error: string };

async function callVendor(settings: Settings, channel: Channel, d: { id: string; to: string; body: string; notificationId: string }): Promise<SendOutcome> {
  const v = settings.vendors[channel];
  try {
    const r = await fetch(`${v.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${v.apiKey}` },
      body: JSON.stringify({ to: d.to, body: d.body, clientRef: d.id, tag: d.notificationId }),
      signal: AbortSignal.timeout(settings.vendorTimeoutMs),
    });
    if (r.status === 202 || r.status === 200) return { kind: 'accepted', messageId: ((await r.json()) as { messageId: string }).messageId };
    if (r.status === 429) return { kind: 'throttled' };
    if (r.status >= 500) return { kind: 'unavailable' };
    return { kind: 'rejected', error: `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}` };
  } catch (err) {
    // Timed out or connection lost after sending: the vendor may have accepted it.
    return { kind: 'unknown', error: (err as Error).message };
  }
}

/**
 * Send one chunk. Each delivery is claimed QUEUED → SENDING first, so a redelivered job (or
 * a second worker) never sends the same delivery twice. A timed-out call is UNKNOWN and is
 * never retried on the same channel: if no receipt comes, the other channel is used.
 */
export async function sendChunk(svc: ServiceContext, settings: Settings, channel: Channel, deliveryIds: readonly string[]): Promise<void> {
  const db = requireDb(svc);
  const work = async (id: string) => {
    for (let attempt = 0; ; attempt++) {
      // Token before claim, so sending_at is when the vendor was actually called.
      if (channel === 'SMS') await takeSmsToken(svc, settings.smsRatePerSecond);
      const [d] = await db
        .update(deliveries)
        .set({ status: 'SENDING', sendingAt: new Date() })
        .where(and(eq(deliveries.id, id), eq(deliveries.status, 'QUEUED')))
        .returning();
      if (!d) return; // already sent, or being sent by someone else
      const out = await callVendor(settings, channel, d);
      if (out.kind === 'accepted') {
        // A fast receipt may already have marked it DELIVERED: never move it backwards.
        await db.execute(sql`
          update deliveries set vendor_message_id = ${out.messageId}, sent_at = coalesce(sent_at, now()),
                 status = case when status = 'SENDING' then 'SENT' else status end
           where id = ${id}`);
        return;
      }
      if (out.kind === 'unknown') {
        await db.update(deliveries).set({ status: 'UNKNOWN', sentAt: new Date(), error: out.error }).where(and(eq(deliveries.id, id), eq(deliveries.status, 'SENDING')));
        return;
      }
      if (out.kind === 'rejected') {
        await db.update(deliveries).set({ status: 'FAILED', finishedAt: new Date(), error: out.error }).where(and(eq(deliveries.id, id), eq(deliveries.status, 'SENDING')));
        return;
      }
      // Not accepted (429 or vendor down): nothing was sent, so it is safe to put it back.
      await db.update(deliveries).set({ status: 'QUEUED', sendingAt: null }).where(and(eq(deliveries.id, id), eq(deliveries.status, 'SENDING')));
      if (out.kind === 'unavailable' || attempt >= 20) throw new Error(`${channel} vendor ${out.kind}; delivery ${id} waits for the retry`);
      await sleep(250 + Math.random() * 750);
    }
  };
  if (channel === 'SMS') {
    for (const id of deliveryIds) await work(id);
  } else {
    // WhatsApp has headroom: a few sends in flight per worker.
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < deliveryIds.length) await work(deliveryIds[next++]!);
    }));
  }
}

// ---------------------------------------------------------------- receipts

export function verifySignature(secret: string, raw: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Apply a vendor receipt. Idempotent; a late receipt still counts (the candidate WAS reached). */
export async function applyReceipt(svc: ServiceContext, channel: Channel, r: { clientRef: string; status: string }): Promise<boolean> {
  const db = requireDb(svc);
  return db.transaction(async (tx) => {
    const [d] = await tx.select().from(deliveries).where(and(eq(deliveries.id, r.clientRef), eq(deliveries.channel, channel)));
    if (!d) return false;
    if (r.status === 'DELIVERED') {
      await tx.update(deliveries).set({ status: 'DELIVERED', finishedAt: new Date() }).where(and(eq(deliveries.id, d.id), sql`${deliveries.status} <> 'DELIVERED'`));
      await tx
        .update(notifications)
        .set({ status: 'DELIVERED', deliveredVia: channel, deliveredAt: new Date() })
        .where(and(eq(notifications.id, d.notificationId), sql`${notifications.status} <> 'DELIVERED'`));
    } else if (r.status === 'FAILED') {
      await tx
        .update(deliveries)
        .set({ status: 'FAILED', finishedAt: new Date(), error: 'vendor receipt: FAILED' })
        .where(and(eq(deliveries.id, d.id), inArray(deliveries.status, ['SENDING', 'SENT', 'UNKNOWN'])));
    }
    return true;
  });
}

// ---------------------------------------------------------------- sweeper

/**
 * Runs every few seconds on one replica at a time (advisory lock):
 *  1. a send stuck in SENDING (its worker died mid-call) becomes UNKNOWN: maybe sent, never re-sent;
 *  2. a send with no receipt in time becomes EXPIRED (SMS silently dropped it, most likely);
 *  3. a notification whose sends are all finished without delivery moves to its other channel,
 *     or, with both channels tried, becomes UNREACHED and an operator is alerted;
 *  4. sends left QUEUED for long (their job was dead-lettered while a vendor was down) are queued again.
 */
export async function sweep(svc: ServiceContext, settings: Settings): Promise<{ expired: number; fallbacks: number; unreached: number }> {
  const db = requireDb(svc);
  return db.transaction(async (tx) => {
    const locked = await tx.execute(sql`select pg_try_advisory_xact_lock(727600) as ok`);
    if (!(locked.rows[0] as { ok: boolean }).ok) return { expired: 0, fallbacks: 0, unreached: 0 };

    await tx.execute(sql`
      update deliveries set status = 'UNKNOWN', sent_at = sending_at, error = 'worker stopped during the vendor call'
       where status = 'SENDING' and sending_at < now() - interval '2 minutes'`);
    const expired = await tx.execute(sql`
      update deliveries set status = 'EXPIRED', finished_at = now()
       where status in ('SENT','UNKNOWN')
         and sent_at < now() - make_interval(secs => case channel when 'SMS' then ${settings.receiptTimeoutSeconds.SMS}::int else ${settings.receiptTimeoutSeconds.WHATSAPP}::int end)`);

    const stuck = await tx.execute(sql`
      select n.id, n.exam_id, n.kind, n.payload, min(d.to) as "to", array_agg(d.channel) as channels
        from notifications n join deliveries d on d.notification_id = n.id
       where n.status = 'PENDING'
       group by n.id
      having bool_and(d.status in ('FAILED','EXPIRED'))
       limit 5000`);
    const rows = stuck.rows as { id: string; exam_id: string; kind: NotificationInput['kind']; payload: Record<string, unknown>; to: string; channels: Channel[] }[];
    const fallbacks = rows
      .filter((r) => r.channels.length < 2)
      .map((r) => {
        const channel = other(r.channels[0]!);
        return { id: uuidv7(), notificationId: r.id, examId: r.exam_id, channel, status: 'QUEUED' as const, to: r.to, body: messageBody(r.kind, r.payload, channel, settings.publicBaseUrl) };
      });
    if (fallbacks.length) {
      await tx.insert(deliveries).values(fallbacks).onConflictDoNothing();
      await queueSends(tx, fallbacks);
    }
    const unreached = rows.filter((r) => r.channels.length >= 2).map((r) => r.id);
    if (unreached.length) {
      await tx.update(notifications).set({ status: 'UNREACHED' }).where(inArray(notifications.id, unreached));
      await svc.broker.alert({
        severity: 'warning',
        source: 'notification',
        code: 'CANDIDATES_UNREACHED',
        message: `${unreached.length} notifications could not be delivered on SMS or WhatsApp; helpdesk call-out needed`,
        details: { notificationIds: unreached.slice(0, 50) },
      });
    }

    const stale = await tx.execute(sql`
      update deliveries set queued_at = now()
       where status = 'QUEUED' and queued_at < now() - interval '10 minutes'
         and id in (select id from deliveries where status = 'QUEUED' and queued_at < now() - interval '10 minutes' limit 20000)
      returning id, channel, exam_id as "examId"`);
    if (stale.rows.length) await queueSends(tx, stale.rows as { id: string; channel: Channel; examId: string }[]);

    const out = { expired: expired.rowCount ?? 0, fallbacks: fallbacks.length, unreached: unreached.length };
    if (out.expired || out.fallbacks || out.unreached) logger.info(out, 'notification sweep');
    return out;
  });
}
