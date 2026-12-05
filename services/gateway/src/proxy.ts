import http from 'node:http';
import type { Request, Response } from 'express';
import { currentContext, logger, traceparentFor } from '@ph/common';

const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

/**
 * Minimal streaming reverse proxy: request and response bodies are piped, never buffered,
 * so large uploads (answer-sheet batches) pass through with constant memory.
 * Adds the trace headers so the downstream service continues the same trace.
 */
export function proxyTo(host: string, port: number, path: string, req: Request, res: Response): void {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k) && v !== undefined) headers[k] = v;
  }
  const ctx = currentContext();
  if (ctx) {
    headers.traceparent = traceparentFor(ctx);
    headers['x-trace-id'] = ctx.traceId;
  }
  headers['x-forwarded-for'] = req.ip ?? '';
  headers['x-forwarded-proto'] = req.protocol;

  const upstream = http.request(
    { host, port, method: req.method, path, headers, agent, timeout: 60_000 },
    (up) => {
      const out: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (!HOP_BY_HOP.has(k) && v !== undefined) out[k] = v;
      }
      res.writeHead(up.statusCode ?? 502, out);
      up.pipe(res);
    },
  );
  upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
  upstream.on('error', (err) => {
    logger.warn({ host, path, err: err.message }, 'proxy error');
    if (!res.headersSent) {
      res.status(502).json({ error: 'bad_gateway', message: `${host} is unavailable` });
    } else {
      res.destroy(err);
    }
  });
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}
