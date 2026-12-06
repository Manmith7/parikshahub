import { eq, sql } from 'drizzle-orm';
import { clock } from './clock.ts';
import { currentContext, newSpanId, newTraceId, runWithContext } from './context.ts';
import type { Database, DbOrTx, Tx } from './db.ts';
import { logger } from './logger.ts';
import { scheduledTasks } from './schema.ts';

export interface ScheduleInput {
  kind: string;
  dueAt: Date;
  payload: Record<string, unknown>;
  examId?: string | null;
  /** Scheduling the same key twice keeps the first task. */
  dedupeKey?: string;
}

/** Schedule a durable timer inside the caller's transaction. Returns false if the dedupe key already existed. */
export async function scheduleTask(tx: DbOrTx, input: ScheduleInput): Promise<boolean> {
  const ctx = currentContext();
  const rows = await tx
    .insert(scheduledTasks)
    .values({
      kind: input.kind,
      dueAt: input.dueAt,
      payload: input.payload,
      examId: input.examId ?? ctx?.examId ?? null,
      dedupeKey: input.dedupeKey ?? null,
      traceId: ctx?.traceId ?? null,
    })
    .onConflictDoNothing()
    .returning({ id: scheduledTasks.id });
  return rows.length > 0;
}

export interface ScheduledTask {
  id: number;
  kind: string;
  examId: string | null;
  payload: Record<string, unknown>;
  attempts: number;
}

export type TaskHandler = (task: ScheduledTask, tx: Tx) => Promise<void>;

export interface SchedulerOptions {
  db: Database;
  handlers: Record<string, TaskHandler>;
  pollMs?: number;
  /** Due tasks run at once (default 8). */
  concurrency?: number;
  maxAttempts?: number;
}

/**
 * Runs due tasks. "Due" is judged on each task's own exam clock, so a scenario that
 * fast-forwards its exam fires its timers at once. Each task runs in its own
 * transaction with a row lock: several replicas never run the same task, and a
 * handler's database work commits together with the task being marked done.
 */
export function startScheduler(opts: SchedulerOptions): { stop(): Promise<void> } {
  const maxAttempts = opts.maxAttempts ?? 10;
  let stopped = false;
  let running: Promise<void> | undefined;

  async function runOne(id: number): Promise<void> {
    await opts.db.transaction(async (tx) => {
      const locked = await tx.execute<{
        id: number;
        kind: string;
        exam_id: string | null;
        payload: Record<string, unknown>;
        attempts: number;
        trace_id: string | null;
      }>(sql`select id, kind, exam_id, payload, attempts, trace_id from scheduled_tasks
              where id = ${id} and status = 'pending' for update skip locked`);
      const row = locked.rows[0];
      if (!row) return;
      const task: ScheduledTask = {
        id: Number(row.id),
        kind: row.kind,
        examId: row.exam_id,
        payload: row.payload,
        attempts: row.attempts,
      };
      const handler = opts.handlers[task.kind];
      const ctx = { traceId: row.trace_id ?? newTraceId(), spanId: newSpanId(), examId: row.exam_id ?? undefined };
      await runWithContext(ctx, async () => {
        if (!handler) {
          await tx
            .update(scheduledTasks)
            .set({ status: 'failed', lastError: `no handler for ${task.kind}`, finishedAt: new Date() })
            .where(eq(scheduledTasks.id, task.id));
          logger.error({ kind: task.kind }, 'scheduled task has no handler');
          return;
        }
        try {
          await tx.transaction(async (inner) => handler(task, inner));
          await tx
            .update(scheduledTasks)
            .set({ status: 'done', attempts: task.attempts + 1, finishedAt: new Date() })
            .where(eq(scheduledTasks.id, task.id));
        } catch (err) {
          const attempts = task.attempts + 1;
          const failed = attempts >= maxAttempts;
          const backoffMs = Math.min(5_000 * 2 ** (attempts - 1), 600_000);
          await tx
            .update(scheduledTasks)
            .set({
              attempts,
              lastError: (err as Error).message.slice(0, 1000),
              status: failed ? 'failed' : 'pending',
              dueAt: new Date(clock.nowMs(task.examId) + backoffMs),
              finishedAt: failed ? new Date() : null,
            })
            .where(eq(scheduledTasks.id, task.id));
          logger.warn({ kind: task.kind, attempts, failed, err: (err as Error).message }, 'scheduled task failed');
        }
      });
    });
  }

  const TASK_CONCURRENCY = opts.concurrency ?? 8;

  async function tick(): Promise<void> {
    const horizonMs = Math.max(0, clock.maxOffsetMs());
    const candidates = await opts.db.execute<{ id: number; exam_id: string | null; due_at: Date }>(
      sql`select id, exam_id, due_at from scheduled_tasks
           where status = 'pending' and due_at <= now() + (${horizonMs} * interval '1 millisecond')
           order by due_at limit 200`,
    );
    // Due on their own exam's clock. Run several at once: each locks its own row (SKIP LOCKED),
    // so a backlog (thousands of reconciliation timers after a busy hour) drains quickly and a
    // newly due timer does not wait behind it for long.
    const due = candidates.rows.filter((c) => new Date(c.due_at).getTime() <= clock.nowMs(c.exam_id));
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(TASK_CONCURRENCY, due.length) }, async () => {
        while (!stopped && next < due.length) await runOne(Number(due[next++]!.id));
      }),
    );
  }

  const timer = setInterval(() => {
    if (running || stopped) return;
    running = tick()
      .catch((err) => logger.error({ err: (err as Error).message }, 'scheduler tick failed'))
      .finally(() => {
        running = undefined;
      });
  }, opts.pollMs ?? 1_000);
  timer.unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (running) await running;
    },
  };
}
