import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { newSpanId, runWithContext, traceIdFromHeaders, newTraceId } from './context.ts';
import { logger } from './logger.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, 'bad_request', message, details);
export const unauthorized = (message = 'Authentication required') => new HttpError(401, 'unauthorized', message);
export const forbidden = (message = 'Not allowed') => new HttpError(403, 'forbidden', message);
export const notFound = (message = 'Not found') => new HttpError(404, 'not_found', message);
export const conflict = (message: string, details?: unknown) => new HttpError(409, 'conflict', message, details);

/** Parse and validate input; a failure becomes a 400 with the zod issues. */
/** Parse a raw (signature-checked) body as JSON, then validate it: malformed input is a 400, not a 500. */
export function parseRawJson<T extends z.ZodType>(schema: T, raw: Buffer): z.output<T> {
  let data: unknown;
  try {
    data = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_json', 'Body is not valid JSON');
  }
  return parseInput(schema, data);
}

export function parseInput<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new HttpError(
      400,
      'validation_failed',
      'The request is not valid',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

/**
 * Express app with trace propagation: an incoming `traceparent` / `x-trace-id` is kept,
 * otherwise a new traceId is started. Every log line and every event emitted while
 * handling the request carries it; the response returns it in `x-trace-id`.
 */
export function createApp(opts: { rawBodyPaths?: RegExp } = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const traceId = traceIdFromHeaders(req.header('traceparent'), req.header('x-trace-id')) ?? newTraceId();
    res.setHeader('x-trace-id', traceId);
    const started = performance.now();
    res.on('finish', () => {
      if (req.path === '/healthz' || req.path === '/readyz') return;
      const entry = {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
      };
      // Reads at debug level so a load test does not drown the logs; writes and errors at info.
      if (req.method === 'GET' && res.statusCode < 400) logger.debug(entry, 'request');
      else logger.info(entry, 'request');
    });
    runWithContext({ traceId, spanId: newSpanId() }, () => next());
  });

  // Paths whose bodies must stay unread (streamed uploads, reverse-proxied requests).
  const json = express.json({ limit: '2mb' });
  const raw = opts.rawBodyPaths;
  app.use((req: Request, res: Response, next: NextFunction) => (raw?.test(req.path) ? next() : json(req, res, next)));
  return app;
}

/** Add the 404 and error handlers. Call after all routes are registered. */
export function finishApp(app: Express): void {
  app.use((_req: Request, _res: Response, next: NextFunction) => next(notFound('No such route')));
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.code, message: err.message, details: err.details });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'bad_json', message: 'Request body is not valid JSON' });
      return;
    }
    logger.error({ err }, 'unhandled request error');
    res.status(500).json({ error: 'internal', message: 'Something went wrong' });
  });
}
