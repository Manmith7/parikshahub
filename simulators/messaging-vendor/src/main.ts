import { createHmac, randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';

/**
 * Messaging-vendor simulator: one program, run twice (CHANNEL=sms and CHANNEL=whatsapp).
 *
 * Behaves like what the IT cell described:
 *   SMS       accepts at most 100 messages a second (more → 429) and silently drops ~2%:
 *             the send is accepted (202) but nothing reaches the handset and no receipt
 *             ever comes. Delivered messages get a DELIVERED receipt a moment later.
 *   WhatsApp  more reliable, higher limit, but receipts arrive late; a number that is not
 *             on WhatsApp gets a FAILED receipt.
 *
 * Like real vendors it does NOT de-duplicate: asked twice, it delivers twice. The handset
 * log records every message that reached a phone, keyed by the sender's `tag` (the
 * notification id), so the scenario runner can prove nobody got the same one twice.
 *
 * Receipts are POSTed to WEBHOOK_URL, signed: x-signature = hex HMAC-SHA256(body, WEBHOOK_SECRET).
 */

const CHANNEL = (process.env.CHANNEL ?? 'sms') as 'sms' | 'whatsapp';
const PORT = Number(process.env.PORT ?? 8080);
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? '';
const SECRET = process.env.WEBHOOK_SECRET ?? `sim-${CHANNEL}-dev-secret`;
const API_KEY = process.env.API_KEY ?? `sim-${CHANNEL}-dev-key`;

const DEFAULTS = {
  sms: { ratePerSecond: 100, dropRate: 0.02, failRate: 0, receiptDelayMs: [200, 2_000] as [number, number] },
  whatsapp: { ratePerSecond: 1_000, dropRate: 0, failRate: 0.005, receiptDelayMs: [2_000, 15_000] as [number, number] },
}[CHANNEL];

const faultsSchema = z.object({
  ratePerSecond: z.number().int().positive().default(DEFAULTS.ratePerSecond),
  /** Share of accepted messages silently lost: no handset delivery, no receipt. */
  dropRate: z.number().min(0).max(1).default(DEFAULTS.dropRate),
  /** Share of accepted messages that fail with a FAILED receipt (e.g. number not on WhatsApp). */
  failRate: z.number().min(0).max(1).default(DEFAULTS.failRate),
  receiptDelayMs: z.tuple([z.number().int().min(0), z.number().int().min(0)]).default(DEFAULTS.receiptDelayMs),
  /** Share of sends answered only after this long (the platform's client times out first), though the message IS sent. */
  slowRate: z.number().min(0).max(1).default(0),
  slowMs: z.number().int().min(0).max(120_000).default(15_000),
  /** Vendor outage: every send gets 503 and nothing is sent. */
  down: z.boolean().default(false),
  /** Deterministic outcomes for repeatable runs. */
  seed: z.number().int().default(1),
});
type Faults = z.infer<typeof faultsSchema>;
let faults: Faults = faultsSchema.parse({});

let seed = faults.seed >>> 0;
const random = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Message {
  messageId: string;
  to: string;
  tag: string;
  clientRef: string;
  body: string;
  outcome: 'DELIVERED' | 'DROPPED' | 'FAILED';
  acceptedAt: string;
  receiptSentAt: string | null;
}

const messages = new Map<string, Message>();
/** Handset log: tag → number of times a message with that tag reached a phone. */
const handset = new Map<string, number>();
const stats = { accepted: 0, throttled: 0, rejectedDown: 0, delivered: 0, dropped: 0, failed: 0, receiptsSent: 0, receiptFailures: 0 };

// Fixed one-second window, as the vendor enforces it.
let windowSecond = 0;
let windowCount = 0;
function takeToken(): boolean {
  const s = Math.floor(Date.now() / 1000);
  if (s !== windowSecond) {
    windowSecond = s;
    windowCount = 0;
  }
  if (windowCount >= faults.ratePerSecond) return false;
  windowCount++;
  return true;
}

async function sendReceipt(m: Message): Promise<void> {
  if (!WEBHOOK_URL) return;
  const body = JSON.stringify({ messageId: m.messageId, clientRef: m.clientRef, status: m.outcome, channel: CHANNEL, at: new Date().toISOString() });
  const signature = createHmac('sha256', SECRET).update(body).digest('hex');
  // Retry receipts a few times, like vendors do; give up after that (the platform must cope).
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await fetch(WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': signature }, body, signal: AbortSignal.timeout(5_000) });
      if (r.ok) {
        m.receiptSentAt = new Date().toISOString();
        stats.receiptsSent++;
        return;
      }
    } catch {
      /* retry */
    }
    await sleep(1_000 * 2 ** attempt);
  }
  stats.receiptFailures++;
}

const sendBody = z.object({ to: z.string().min(8).max(20), body: z.string().min(1).max(1_000), clientRef: z.string().min(1).max(100), tag: z.string().min(1).max(100) });

const app = express();
app.use('/control', express.json({ limit: '50mb' }));
app.use(express.json({ limit: '64kb' }));
app.get('/healthz', (_req, res) => res.json({ ok: true, channel: CHANNEL }));

app.post('/v1/messages', async (req: Request, res: Response) => {
  if (req.header('authorization') !== `Bearer ${API_KEY}`) return void res.status(401).json({ error: 'unauthorized' });
  if (faults.down) {
    stats.rejectedDown++;
    return void res.status(503).json({ error: 'vendor_unavailable' });
  }
  const parsed = sendBody.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: 'bad_request', details: parsed.error.issues });
  if (!takeToken()) {
    stats.throttled++;
    return void res.status(429).set('retry-after', '1').json({ error: 'rate_limited', limitPerSecond: faults.ratePerSecond });
  }
  const r = random();
  const outcome: Message['outcome'] = r < faults.dropRate ? 'DROPPED' : r < faults.dropRate + faults.failRate ? 'FAILED' : 'DELIVERED';
  const m: Message = { messageId: randomUUID(), ...parsed.data, outcome, acceptedAt: new Date().toISOString(), receiptSentAt: null };
  messages.set(m.messageId, m);
  stats.accepted++;
  const [lo, hi] = faults.receiptDelayMs;
  const delay = lo + Math.floor(random() * Math.max(0, hi - lo));
  setTimeout(() => {
    if (m.outcome === 'DROPPED') {
      stats.dropped++; // silently: no handset, no receipt
      return;
    }
    if (m.outcome === 'DELIVERED') {
      stats.delivered++;
      handset.set(m.tag, (handset.get(m.tag) ?? 0) + 1);
    } else stats.failed++;
    void sendReceipt(m);
  }, delay);
  if (random() < faults.slowRate) await sleep(faults.slowMs);
  res.status(202).json({ messageId: m.messageId });
});

app.get('/v1/messages/:id', (req: Request, res: Response) => {
  const m = messages.get(String(req.params.id));
  if (!m) return void res.status(404).json({ error: 'not_found' });
  // Like the real thing: a dropped message still looks "accepted" here.
  res.json({ messageId: m.messageId, clientRef: m.clientRef, status: m.outcome === 'DROPPED' ? 'ACCEPTED' : m.receiptSentAt ? m.outcome : 'ACCEPTED' });
});

// ---- control plane for the scenario runner (never exposed publicly) ----
app.get('/control', (_req, res) => res.json({ channel: CHANNEL, faults, stats, messages: messages.size }));
app.post('/control', (req: Request, res: Response) => {
  faults = faultsSchema.parse({ ...faults, ...req.body });
  if (req.body?.seed !== undefined) seed = faults.seed >>> 0;
  res.json({ faults });
});
app.post('/control/reset', (_req, res) => {
  faults = faultsSchema.parse({});
  seed = faults.seed >>> 0;
  res.json({ faults });
});
/** Handset view for the given tags: how many times each reached a phone, and what the vendor did with each send. */
app.post('/control/handset', (req: Request, res: Response) => {
  const tags = z.array(z.string()).max(1_000_000).parse(req.body?.tags ?? []);
  const sends = new Map<string, { outcome: string; count: number }[]>();
  for (const m of messages.values()) {
    if (!sends.has(m.tag)) sends.set(m.tag, []);
    sends.get(m.tag)!.push({ outcome: m.outcome, count: 1 });
  }
  res.json(
    Object.fromEntries(
      tags.map((t) => [t, { received: handset.get(t) ?? 0, sends: sends.get(t)?.length ?? 0, dropped: sends.get(t)?.filter((s) => s.outcome === 'DROPPED').length ?? 0 }]),
    ),
  );
});

app.listen(PORT, () => console.log(JSON.stringify({ msg: 'messaging vendor simulator listening', channel: CHANNEL, port: PORT, faults })));
