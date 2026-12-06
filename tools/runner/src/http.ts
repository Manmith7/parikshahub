export interface HttpResult<T = unknown> {
  status: number;
  body: T;
  traceId: string | null;
}

export interface CallOptions {
  token?: string;
  body?: unknown;
  raw?: { data: Buffer; contentType: string };
  timeoutMs?: number;
}

/** Thin HTTP client: never throws on a status code, so scenarios can assert on any outcome. */
export async function call<T = unknown>(baseUrl: string, method: string, path: string, opts: CallOptions = {}): Promise<HttpResult<T>> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: Uint8Array | string | undefined;
  if (opts.raw) {
    headers['content-type'] = opts.raw.contentType;
    body = new Uint8Array(opts.raw.data);
  } else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const r = await fetch(`${baseUrl}${path}`, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
  const text = await r.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: r.status, body: parsed as T, traceId: r.headers.get('x-trace-id') };
}

export function expectStatus<T>(res: HttpResult<T>, ...ok: number[]): T {
  if (!ok.includes(res.status)) {
    throw new Error(`expected HTTP ${ok.join('/')} but got ${res.status}: ${JSON.stringify(res.body).slice(0, 500)}`);
  }
  return res.body;
}
