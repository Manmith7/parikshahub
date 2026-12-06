import { and, desc, eq, sql } from 'drizzle-orm';
import { type Database, type Tx, emitEvent, emitEvents, logger } from '@ph/common';
import type { PayloadOf } from '@ph/contracts';
import { runs, seatAssignments } from './db/schema.ts';
import { type AllocCandidate, type AllocSlot, allocate } from './domain/allocate.ts';

/** Every allocation mutation for an exam (run commit, centre cancellation) holds this lock. */
export async function lockExam(tx: Tx, examId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(727100, hashtext(${examId}))`);
}

interface CandidateRow {
  candidate_id: string;
  submitted_at: string;
  district_prefs: string[];
  needs_ground_floor: boolean;
  needs_scribe: boolean;
}

export interface SeatRow {
  id: string | number;
  centre_id: string;
  centre_name: string;
  district: string;
  shift: number;
  seat_no: number;
  ground_floor: boolean;
  scribe_room: boolean;
}

export async function loadEligible(tx: Tx, examId: string): Promise<AllocCandidate[]> {
  const res = await tx.execute(sql`
    select c.candidate_id, c.submitted_at, c.district_prefs, c.needs_ground_floor, c.needs_scribe
      from candidates c
      join fee_clearances f on f.exam_id = c.exam_id and f.candidate_id = c.candidate_id
     where c.exam_id = ${examId}`);
  return (res.rows as unknown as CandidateRow[]).map((r) => ({
    id: r.candidate_id,
    submittedAt: r.submitted_at,
    prefs: r.district_prefs,
    needsGroundFloor: r.needs_ground_floor,
    needsScribe: r.needs_scribe,
  }));
}

/** Seats of ACTIVE centres. With `freeOnly`, seats already assigned are left out. */
export async function loadSeats(tx: Tx, examId: string, opts: { freeOnly?: boolean; statuses?: string[] } = {}): Promise<SeatRow[]> {
  const statuses = opts.statuses ?? ['ACTIVE'];
  const res = await tx.execute(sql`
    select s.id, s.centre_id, c.name as centre_name, c.district, s.shift, s.seat_no, s.ground_floor, s.scribe_room
      from seats s
      join centres c on c.exam_id = s.exam_id and c.centre_id = s.centre_id
     where s.exam_id = ${examId}
       and c.status = any(${`{${statuses.join(',')}}`}::text[])
       ${opts.freeOnly ? sql`and not exists (select 1 from seat_assignments a where a.seat_id = s.id)` : sql``}`);
  return res.rows as unknown as SeatRow[];
}

export const seatKey = (centreId: string, shift: number, seatNo: number) => `${centreId}/${shift}/${seatNo}`;

export function toSlots(rows: readonly SeatRow[]): AllocSlot[] {
  const slots = new Map<string, AllocSlot>();
  for (const r of rows) {
    const key = `${r.centre_id}/${r.shift}`;
    let slot = slots.get(key);
    if (!slot) {
      slot = { centreId: r.centre_id, district: r.district, shift: r.shift, scribeSeats: [], groundFloorSeats: [], otherSeats: [] };
      slots.set(key, slot);
    }
    if (r.scribe_room) slot.scribeSeats.push(r.seat_no);
    else if (r.ground_floor) slot.groundFloorSeats.push(r.seat_no);
    else slot.otherSeats.push(r.seat_no);
  }
  return [...slots.values()];
}

export function seatPayload(seat: SeatRow): PayloadOf<'allocation.seat_assignment_changed'>['seat'] {
  return {
    centreId: seat.centre_id,
    centreName: seat.centre_name,
    district: seat.district,
    shift: seat.shift,
    seatNo: seat.seat_no,
    groundFloor: seat.ground_floor,
    scribeRoom: seat.scribe_room,
  };
}

const INSERT_CHUNK = 2_000;

export interface RunJob {
  runId: string;
}

/**
 * Execute one allocation run. Safe to repeat: a finished run is left alone, and an
 * interrupted one (worker killed mid-way) rolls back completely and runs again on redelivery.
 */
export async function executeRun(db: Database, job: RunJob, opts: { allowFaults: boolean }): Promise<void> {
  const [run] = await db
    .select({ id: runs.id, examId: runs.examId, mode: runs.mode, status: runs.status, fault: runs.fault })
    .from(runs)
    .where(eq(runs.id, job.runId));
  if (!run || run.status === 'DONE' || run.status === 'FAILED') {
    logger.info({ runId: job.runId, status: run?.status }, 'allocation run already finished or unknown; nothing to do');
    return;
  }
  // The fault is cleared before it fires, so the redelivered job runs normally.
  await db.update(runs).set({ status: 'RUNNING', attempts: sql`${runs.attempts} + 1`, fault: null }).where(eq(runs.id, run.id));
  const crash = opts.allowFaults && run.fault === 'crash';
  const started = Date.now();

  try {
    await db.transaction(async (tx) => {
      await lockExam(tx, run.examId);
      const eligible = await loadEligible(tx, run.examId);
      const seatRows = await loadSeats(tx, run.examId);
      const result = allocate(eligible, toSlots(seatRows));
      const stats = {
        eligible: eligible.length,
        seats: seatRows.length,
        placed: result.assignments.length,
        unplaced: result.unplaced.length,
        byPreference: { first: result.byPreference[1], second: result.byPreference[2], third: result.byPreference[3], outOfPreference: result.byPreference[0] },
        computeMs: Date.now() - started,
      };

      if (run.mode === 'DRY_RUN') {
        const [committed] = await tx
          .select({ outputHash: runs.outputHash, inputHash: runs.inputHash })
          .from(runs)
          .where(and(eq(runs.examId, run.examId), eq(runs.mode, 'COMMIT'), eq(runs.status, 'DONE')))
          .orderBy(desc(runs.createdAt))
          .limit(1);
        await finish(tx, run.id, 'DONE', result.inputHash, result.outputHash, {
          ...stats,
          committedOutputHash: committed?.outputHash ?? null,
          matchesCommitted: committed ? committed.outputHash === result.outputHash : null,
        });
        return;
      }

      // COMMIT. After the first commit, changes are incremental (centre cancellation, C4):
      // a full re-allocation would move candidates who already hold admit cards.
      const [existing] = await tx.select({ n: sql<number>`count(*)::int` }).from(seatAssignments).where(eq(seatAssignments.examId, run.examId));
      if ((existing?.n ?? 0) > 0) {
        await finish(tx, run.id, 'FAILED', result.inputHash, null, stats, 'Allocation already committed for this exam; later changes are incremental (centre cancellation)');
        return;
      }
      if (result.unplaced.length > 0) {
        await finish(tx, run.id, 'FAILED', result.inputHash, null, { ...stats, unplacedSample: result.unplaced.slice(0, 20) }, `${result.unplaced.length} candidates cannot be placed on a suitable seat; add capacity and run again`);
        return;
      }

      const byPosition = new Map(seatRows.map((s) => [seatKey(s.centre_id, s.shift, s.seat_no), s]));
      const rows = result.assignments.map((a) => {
        const seat = byPosition.get(seatKey(a.centreId, a.shift, a.seatNo))!;
        return { a, seat };
      });
      for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
        await tx.insert(seatAssignments).values(
          rows.slice(i, i + INSERT_CHUNK).map(({ a, seat }) => ({
            examId: run.examId,
            candidateId: a.candidateId,
            seatId: Number(seat.id),
            version: 1,
            reason: 'INITIAL' as const,
            preferenceRank: a.preferenceRank,
            runId: run.id,
          })),
        );
      }
      await emitEvents(
        tx,
        rows.map(({ a, seat }) => ({
          type: 'allocation.seat_assignment_changed' as const,
          examId: run.examId,
          aggregateId: a.candidateId,
          aggregateVersion: 1,
          payload: { candidateId: a.candidateId, assignmentVersion: 1, seat: seatPayload(seat), reason: 'INITIAL' as const, priority: 'NORMAL' as const },
        })),
      );
      await emitEvent(tx, {
        type: 'allocation.run_committed',
        examId: run.examId,
        aggregateId: run.id,
        payload: { runId: run.id, candidates: rows.length, inputHash: result.inputHash, outputHash: result.outputHash },
      });

      if (crash) {
        // Everything is written but not committed: dying here must leave no trace.
        logger.warn({ runId: run.id }, 'FAULT: crashing allocation worker before commit');
        process.exit(137);
      }
      await finish(tx, run.id, 'DONE', result.inputHash, result.outputHash, { ...stats, totalMs: Date.now() - started });
    });
  } catch (err) {
    logger.error({ runId: run.id, err: (err as Error).message }, 'allocation run failed');
    throw err;
  }
  logger.info({ runId: run.id, mode: run.mode, ms: Date.now() - started }, 'allocation run finished');
}

async function finish(
  tx: Tx,
  runId: string,
  status: 'DONE' | 'FAILED',
  inputHash: string,
  outputHash: string | null,
  stats: Record<string, unknown>,
  error?: string,
): Promise<void> {
  await tx
    .update(runs)
    .set({ status, inputHash, outputHash, stats, error: error ?? null, finishedAt: new Date() })
    .where(eq(runs.id, runId));
}
