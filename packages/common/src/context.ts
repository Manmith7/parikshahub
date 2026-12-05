import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/**
 * Trace context carried through HTTP requests, events, jobs and logs.
 * One traceId follows a piece of work across every service it touches.
 */
export interface TraceContext {
  traceId: string;
  spanId: string;
  /** eventId or job id that caused the current unit of work. */
  causationId?: string;
  examId?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function currentContext(): TraceContext | undefined {
  return storage.getStore();
}

export function runWithContext<T>(ctx: TraceContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function newTraceId(): string {
  return randomBytes(16).toString('hex');
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

/** A context for new work: keeps the current traceId if there is one. */
export function childContext(overrides: Partial<TraceContext> = {}): TraceContext {
  const parent = currentContext();
  return {
    traceId: overrides.traceId ?? parent?.traceId ?? newTraceId(),
    spanId: newSpanId(),
    causationId: overrides.causationId ?? parent?.causationId,
    examId: overrides.examId ?? parent?.examId,
  };
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;

/** Accepts a W3C `traceparent` header or a bare 32-hex `x-trace-id`. */
export function traceIdFromHeaders(traceparent?: string, xTraceId?: string): string | undefined {
  const m = traceparent ? TRACEPARENT.exec(traceparent) : null;
  if (m?.[1] && m[1] !== '0'.repeat(32)) return m[1];
  if (xTraceId && TRACE_ID.test(xTraceId)) return xTraceId;
  return undefined;
}

export function traceparentFor(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-01`;
}
