import { pino, stdTimeFunctions } from 'pino';
import { currentContext } from './context.ts';

/**
 * JSON logs to stdout. Every line carries the current traceId and examId,
 * so `docker compose logs | grep <traceId>` follows one request or job everywhere.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: process.env.SERVICE_NAME ?? 'unknown', role: process.env.ROLE ?? 'api' },
  timestamp: stdTimeFunctions.isoTime,
  mixin() {
    const ctx = currentContext();
    return ctx ? { traceId: ctx.traceId, examId: ctx.examId } : {};
  },
});

export type Logger = typeof logger;
