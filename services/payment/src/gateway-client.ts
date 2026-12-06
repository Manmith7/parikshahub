import { createHmac, timingSafeEqual } from 'node:crypto';

export interface GatewayOrder {
  id: string;
  receipt: string;
  amount: number;
  status: 'created' | 'paid' | 'cancelled';
  paymentId: string | null;
}

export type CreateResult = { ok: true; order: GatewayOrder } | { ok: false; reason: 'timeout' | 'error'; detail: string };

export interface GatewayClient {
  /** Idempotent on the receipt (our order id): retrying never creates a second gateway order. */
  createOrder(receipt: string, amountPaise: number): Promise<CreateResult>;
  findByReceipt(receipt: string): Promise<GatewayOrder | null>;
  /** 'cancelled' guarantees the order can no longer be captured. */
  cancel(gatewayOrderId: string): Promise<{ outcome: 'cancelled' } | { outcome: 'already_paid'; paymentId: string }>;
  /**
   * Refund a captured payment. The idempotency key makes a repeat (after a timeout or a lost
   * response) return the first refund instead of making a second one. Throws when the outcome
   * is unknown, so the caller retries with the same key.
   */
  refund(paymentId: string, amountPaise: number, idempotencyKey: string): Promise<{ id: string; status: string }>;
  verifySignature(rawBody: Buffer, signature: string | undefined): boolean;
}

export function createGatewayClient(cfg: {
  baseUrl: string;
  notifyUrl: string;
  secret: string;
  createTimeoutMs: number;
  refundTimeoutMs: number;
}): GatewayClient {
  const call = async (path: string, init: RequestInit = {}, timeoutMs = 5_000) =>
    fetch(`${cfg.baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });

  return {
    async createOrder(receipt, amountPaise) {
      try {
        const r = await call(
          '/orders',
          { method: 'POST', body: JSON.stringify({ receipt, amount: amountPaise, notifyUrl: cfg.notifyUrl }) },
          cfg.createTimeoutMs,
        );
        if (!r.ok) return { ok: false, reason: 'error', detail: `HTTP ${r.status}` };
        return { ok: true, order: (await r.json()) as GatewayOrder };
      } catch (err) {
        const name = (err as Error).name;
        return { ok: false, reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error', detail: (err as Error).message };
      }
    },
    async findByReceipt(receipt) {
      const r = await call(`/orders?receipt=${encodeURIComponent(receipt)}`);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`gateway status query failed: HTTP ${r.status}`);
      return (await r.json()) as GatewayOrder;
    },
    async cancel(gatewayOrderId) {
      const r = await call(`/orders/${encodeURIComponent(gatewayOrderId)}/cancel`, { method: 'POST' });
      if (r.status === 409) {
        const body = (await r.json()) as { paymentId: string };
        return { outcome: 'already_paid', paymentId: body.paymentId };
      }
      if (!r.ok) throw new Error(`gateway cancel failed: HTTP ${r.status}`);
      return { outcome: 'cancelled' };
    },
    async refund(paymentId, amountPaise, idempotencyKey) {
      const r = await call('/refunds', { method: 'POST', body: JSON.stringify({ paymentId, amount: amountPaise, idempotencyKey }) }, cfg.refundTimeoutMs);
      if (!r.ok) throw new Error(`gateway refund failed: HTTP ${r.status}`);
      return (await r.json()) as { id: string; status: string };
    },
    verifySignature(rawBody, signature) {
      if (!signature) return false;
      const expected = Buffer.from(createHmac('sha256', cfg.secret).update(rawBody).digest('hex'));
      const given = Buffer.from(signature);
      return expected.length === given.length && timingSafeEqual(expected, given);
    },
  };
}
