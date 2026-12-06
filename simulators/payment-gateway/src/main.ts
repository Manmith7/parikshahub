import { createHmac, randomUUID } from 'node:crypto';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';

/**
 * Payment-gateway simulator. Behaves like a hosted-checkout gateway:
 *   - an order is created per merchant receipt (idempotent on the receipt),
 *   - an order can be captured at most once, and never after it was cancelled,
 *   - the result is reported by signed callback AND by status query.
 * Fault switches reproduce what Finance described: a create call that times out,
 * the same success callback sent twice (one of them held back, released on demand
 * to simulate "an hour late"), and a status query that lags behind the callback.
 */

const PORT = Number(process.env.PORT ?? 8080);
const SECRET = process.env.GATEWAY_WEBHOOK_SECRET ?? 'sim-gateway-dev-secret';

interface Order {
  id: string;
  receipt: string;
  amount: number;
  notifyUrl: string;
  status: 'created' | 'paid' | 'cancelled';
  paymentId: string | null;
  createdAt: string;
}

interface Refund {
  id: string;
  idempotencyKey: string;
  paymentId: string;
  amount: number;
  status: 'processed';
}

interface Callback {
  url: string;
  body: string;
}

const faultsSchema = z.object({
  /** Delay before answering POST /orders; the platform's client times out first. */
  createDelayMs: z.number().int().min(0).max(60_000).default(0),
  /** How many times each callback is delivered. */
  callbackCopies: z.number().int().min(1).max(5).default(1),
  /** Hold the last copy of each callback until POST /control/release-held. */
  holdLastCallback: z.boolean().default(false),
  /** Status query keeps reporting "created" for paid orders (disagrees with the callback). */
  staleStatus: z.boolean().default(false),
  /** Delay before answering POST /refunds. */
  refundDelayMs: z.number().int().min(0).max(60_000).default(0),
  /** Share of refunds whose first request is processed but whose answer never arrives (connection cut). */
  refundLostResponseRate: z.number().min(0).max(1).default(0),
  /** Share of refunds whose first request fails with 503 before anything is processed. */
  refundErrorRate: z.number().min(0).max(1).default(0),
});
type Faults = z.infer<typeof faultsSchema>;

let faults: Faults = faultsSchema.parse({});
const orders = new Map<string, Order>();
const byReceipt = new Map<string, string>();
const byPayment = new Map<string, string>();
const refunds = new Map<string, Refund>();
let held: Callback[] = [];
const captures: { receipt: string; orderId: string; paymentId: string; at: string }[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sign(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('hex');
}

async function deliver(cb: Callback, attempts = 5): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(cb.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-gateway-signature': sign(cb.body) },
        body: cb.body,
        signal: AbortSignal.timeout(5_000),
      });
      if (r.status < 500) return;
    } catch {
      /* retry */
    }
    await sleep(500 * (i + 1));
  }
  console.warn(`callback to ${cb.url} not delivered after ${attempts} attempts`);
}

function sendCallbacks(order: Order, event: 'payment.captured' | 'payment.failed'): void {
  const body = JSON.stringify({
    eventId: `evt_${randomUUID()}`,
    event,
    orderId: order.id,
    receipt: order.receipt,
    paymentId: order.paymentId,
    amount: order.amount,
    status: order.status,
    at: new Date().toISOString(),
  });
  // Every copy is the same notification: same eventId, same body.
  const copies = Array.from({ length: faults.callbackCopies }, () => ({ url: order.notifyUrl, body }));
  if (faults.holdLastCallback && copies.length > 1) held.push(copies.pop()!);
  for (const cb of copies) void deliver(cb);
}

function view(o: Order) {
  const reported = faults.staleStatus && o.status === 'paid' ? 'created' : o.status;
  return { ...o, status: reported, paymentId: reported === 'paid' ? o.paymentId : null };
}

const app = express();
app.use(express.json());

app.post('/orders', async (req: Request, res: Response) => {
  const body = z.object({ receipt: z.string().min(1), amount: z.number().int().positive(), notifyUrl: z.string().url() }).parse(req.body);
  let id = byReceipt.get(body.receipt);
  if (!id) {
    id = `order_${randomUUID().slice(0, 18)}`;
    orders.set(id, { id, receipt: body.receipt, amount: body.amount, notifyUrl: body.notifyUrl, status: 'created', paymentId: null, createdAt: new Date().toISOString() });
    byReceipt.set(body.receipt, id);
  }
  if (faults.createDelayMs > 0) await sleep(faults.createDelayMs);
  res.status(200).json(view(orders.get(id)!));
});

app.get('/orders', (req: Request, res: Response) => {
  const id = byReceipt.get(String(req.query.receipt ?? ''));
  if (!id) return void res.status(404).json({ error: 'not_found' });
  res.json(view(orders.get(id)!));
});

app.get('/orders/:id', (req: Request, res: Response) => {
  const o = orders.get(String(req.params.id));
  if (!o) return void res.status(404).json({ error: 'not_found' });
  res.json(view(o));
});

function pay(o: Order | undefined, outcome: 'success' | 'failure', res: Response): void {
  if (!o) return void res.status(404).json({ error: 'not_found' });
  if (o.status === 'cancelled') return void res.status(410).json({ error: 'order_cancelled' });
  if (o.status === 'paid') return void res.status(409).json({ error: 'already_paid' });
  if (outcome === 'failure') {
    sendCallbacks(o, 'payment.failed');
    return void res.json(view(o));
  }
  o.status = 'paid';
  o.paymentId = `pay_${randomUUID().slice(0, 18)}`;
  byPayment.set(o.paymentId, o.id);
  captures.push({ receipt: o.receipt, orderId: o.id, paymentId: o.paymentId, at: new Date().toISOString() });
  sendCallbacks(o, 'payment.captured');
  res.json({ ...o });
}

const payBody = z.object({ outcome: z.enum(['success', 'failure']).default('success') });
app.post('/orders/:id/pay', (req: Request, res: Response) => pay(orders.get(String(req.params.id)), payBody.parse(req.body ?? {}).outcome, res));
app.post('/orders/by-receipt/:receipt/pay', (req: Request, res: Response) => {
  const id = byReceipt.get(String(req.params.receipt));
  pay(id ? orders.get(id) : undefined, payBody.parse(req.body ?? {}).outcome, res);
});

app.post('/orders/:id/cancel', (req: Request, res: Response) => {
  const o = orders.get(String(req.params.id));
  if (!o) return void res.status(404).json({ error: 'not_found' });
  if (o.status === 'paid') return void res.status(409).json({ error: 'already_paid', paymentId: o.paymentId });
  o.status = 'cancelled';
  res.json(view(o));
});

/** Deterministic per key, so a fault hits the same refunds whatever the concurrency. */
function hits(key: string, salt: string, rate: number): boolean {
  if (rate <= 0) return false;
  const h = createHmac('sha256', salt).update(key).digest();
  return h.readUInt32BE(0) / 0x1_0000_0000 < rate;
}
const refundRequests = new Map<string, number>();

app.post('/refunds', async (req: Request, res: Response) => {
  const body = z.object({ paymentId: z.string(), amount: z.number().int().positive(), idempotencyKey: z.string().min(1) }).parse(req.body);
  const attempt = (refundRequests.get(body.idempotencyKey) ?? 0) + 1;
  refundRequests.set(body.idempotencyKey, attempt);
  if (attempt === 1 && hits(body.idempotencyKey, 'error', faults.refundErrorRate)) return void res.status(503).json({ error: 'temporarily_unavailable' });
  const paidOrderId = byPayment.get(body.paymentId);
  const payment = paidOrderId ? orders.get(paidOrderId) : undefined;
  if (!payment || payment.status !== 'paid') return void res.status(404).json({ error: 'payment_not_found' });
  let r = refunds.get(body.idempotencyKey);
  if (!r) {
    // A refund without the same key is a new refund: that is how a careless client refunds twice.
    r = { id: `rfnd_${randomUUID().slice(0, 18)}`, idempotencyKey: body.idempotencyKey, paymentId: body.paymentId, amount: body.amount, status: 'processed' };
    refunds.set(body.idempotencyKey, r);
  }
  if (attempt === 1 && hits(body.idempotencyKey, 'lost', faults.refundLostResponseRate)) return void req.socket.destroy();
  if (faults.refundDelayMs > 0) await sleep(faults.refundDelayMs);
  res.json(r);
});

// Hosted checkout page, so the demo UI can "pay".
app.get('/pay/:id', (req: Request, res: Response) => {
  const o = orders.get(String(req.params.id));
  if (!o) return void res.status(404).send('Unknown order');
  res.type('html').send(`<!doctype html><title>Simulated gateway</title><body style="font-family:sans-serif;max-width:30rem;margin:3rem auto">
<h2>Simulated payment gateway</h2><p>Order ${o.id}<br>Amount ₹${(o.amount / 100).toFixed(2)}<br>Status: ${o.status}</p>
<button onclick="fetch('/orders/${o.id}/pay',{method:'POST',headers:{'content-type':'application/json'},body:'{\\"outcome\\":\\"success\\"}'}).then(r=>r.json()).then(j=>document.body.insertAdjacentHTML('beforeend','<pre>'+JSON.stringify(j,null,2)+'</pre>'))">Pay</button>
<button onclick="fetch('/orders/${o.id}/pay',{method:'POST',headers:{'content-type':'application/json'},body:'{\\"outcome\\":\\"failure\\"}'}).then(r=>r.json()).then(j=>document.body.insertAdjacentHTML('beforeend','<pre>'+JSON.stringify(j,null,2)+'</pre>'))">Fail</button></body>`);
});

// ---- control plane for the scenario runner ----
app.get('/control', (_req: Request, res: Response) => res.json({ faults, held: held.length }));
app.post('/control', (req: Request, res: Response) => {
  faults = faultsSchema.parse({ ...faults, ...req.body });
  res.json({ faults });
});
app.post('/control/reset', (_req: Request, res: Response) => {
  faults = faultsSchema.parse({});
  held = [];
  res.json({ faults });
});
app.post('/control/release-held', async (_req: Request, res: Response) => {
  const toSend = held;
  held = [];
  await Promise.all(toSend.map((cb) => deliver(cb)));
  res.json({ released: toSend.length });
});
app.get('/control/captures', (req: Request, res: Response) => {
  const receipt = req.query.receipt ? String(req.query.receipt) : undefined;
  res.json(receipt ? captures.filter((c) => c.receipt === receipt) : captures);
});
app.get('/control/refunds', (_req: Request, res: Response) =>
  res.json([...refunds.values()].map((r) => ({ ...r, requests: refundRequests.get(r.idempotencyKey) ?? 0 }))),
);
app.get('/healthz', (_req: Request, res: Response) => res.json({ ok: true, service: 'sim-payment-gateway' }));

app.use((err: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
  if (err instanceof z.ZodError) return void res.status(400).json({ error: 'bad_request', issues: err.issues });
  res.status(500).json({ error: 'internal', message: (err as Error).message });
});

app.listen(PORT, () => console.log(`sim-payment-gateway listening on ${PORT}`));
