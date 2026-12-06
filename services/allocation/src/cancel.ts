import { and, eq, inArray, sql } from 'drizzle-orm';
import { type Tx, emitEvents, logger } from '@ph/common';
import { centres } from './db/schema.ts';
import { allocate } from './domain/allocate.ts';
import { type SeatRow, lockExam, seatKey, seatPayload, toSlots } from './run.ts';

export interface CancelResult {
  centreId: string;
  alreadyCancelled: boolean;
  moved: number;
  activated: string[];
  byShift: Record<number, number>;
  byPreference: { first: number; second: number; third: number; outOfPreference: number };
}

export class CancelError extends Error {
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}

interface Affected {
  candidate_id: string;
  version: number;
  shift: number;
  submitted_at: string;
  district_prefs: string[];
  needs_ground_floor: boolean;
  needs_scribe: boolean;
}

/**
 * Cancel a centre after seats were allocated (scenario 3). Only its candidates move; nobody
 * else's seat changes. Each moves within the SAME shift (their paper and time stay the same),
 * by the same rules as the main allocation (accessibility first, then district preference),
 * onto free seats of active centres or of the district's standby centres, which are
 * activated as needed. All or nothing: if anyone cannot be placed, nothing changes.
 *
 * Each move is a new assignment version announced as urgent, so admit cards are reissued
 * ahead of any bulk work, old cards turn invalid and the candidate is notified once.
 */
export async function cancelCentre(tx: Tx, examId: string, centreId: string): Promise<CancelResult> {
  await lockExam(tx, examId);
  const [centre] = await tx.select().from(centres).where(and(eq(centres.examId, examId), eq(centres.centreId, centreId))).for('update');
  if (!centre) throw new CancelError(`No centre ${centreId}`);
  const empty = { first: 0, second: 0, third: 0, outOfPreference: 0 };
  if (centre.status === 'CANCELLED') return { centreId, alreadyCancelled: true, moved: 0, activated: [], byShift: {}, byPreference: empty };
  if (centre.status !== 'ACTIVE') throw new CancelError(`Centre ${centreId} is ${centre.status}, not ACTIVE`);

  const affectedRes = await tx.execute(sql`
    select a.candidate_id, a.version, s.shift, c.submitted_at, c.district_prefs, c.needs_ground_floor, c.needs_scribe
      from seat_assignments a
      join seats s on s.id = a.seat_id
      join candidates c on c.exam_id = a.exam_id and c.candidate_id = a.candidate_id
     where a.exam_id = ${examId} and s.centre_id = ${centreId}`);
  const affected = affectedRes.rows as unknown as Affected[];

  await tx.update(centres).set({ status: 'CANCELLED' }).where(and(eq(centres.examId, examId), eq(centres.centreId, centreId)));

  // Free seats elsewhere: active centres and standby reserves (the cancelled centre is excluded by its new status).
  const freeRes = await tx.execute(sql`
    select s.id, s.centre_id, c.name as centre_name, c.district, c.status, s.shift, s.seat_no, s.ground_floor, s.scribe_room
      from seats s
      join centres c on c.exam_id = s.exam_id and c.centre_id = s.centre_id
     where s.exam_id = ${examId} and c.status in ('ACTIVE','STANDBY')
       and not exists (select 1 from seat_assignments a where a.seat_id = s.id)`);
  const free = freeRes.rows as unknown as (SeatRow & { status: string })[];
  const byPosition = new Map(free.map((s) => [seatKey(s.centre_id, s.shift, s.seat_no), s]));
  const versionOf = new Map(affected.map((a) => [a.candidate_id, a.version]));

  const moves: { candidateId: string; seat: SeatRow; preferenceRank: number; version: number }[] = [];
  const byShift: Record<number, number> = {};
  const byPreference = { ...empty };
  for (const shift of [...new Set(affected.map((a) => a.shift))].sort()) {
    const people = affected
      .filter((a) => a.shift === shift)
      .map((a) => ({ id: a.candidate_id, submittedAt: a.submitted_at, prefs: a.district_prefs, needsGroundFloor: a.needs_ground_floor, needsScribe: a.needs_scribe }));
    const result = allocate(people, toSlots(free.filter((s) => s.shift === shift)));
    if (result.unplaced.length) {
      throw new CancelError(`${result.unplaced.length} candidates of shift ${shift} cannot be moved to a suitable free seat; add standby capacity first`, {
        unplaced: result.unplaced.slice(0, 20),
      });
    }
    for (const a of result.assignments) {
      const seat = byPosition.get(seatKey(a.centreId, a.shift, a.seatNo))!;
      moves.push({ candidateId: a.candidateId, seat, preferenceRank: a.preferenceRank, version: versionOf.get(a.candidateId)! + 1 });
    }
    byShift[shift] = result.assignments.length;
    byPreference.first += result.byPreference[1];
    byPreference.second += result.byPreference[2];
    byPreference.third += result.byPreference[3];
    byPreference.outOfPreference += result.byPreference[0];
  }

  // Standby centres that received anyone become active.
  const activated = [...new Set(moves.map((m) => m.seat.centre_id))].filter((id) => free.find((s) => s.centre_id === id)?.status === 'STANDBY').sort();
  if (activated.length) await tx.update(centres).set({ status: 'ACTIVE' }).where(and(eq(centres.examId, examId), inArray(centres.centreId, activated)));

  // Move only the affected rows; the version check makes a concurrent change impossible to overwrite.
  for (let i = 0; i < moves.length; i += 1_000) {
    const slice = moves.slice(i, i + 1_000);
    const values = sql.join(
      slice.map((m) => sql`(${m.candidateId}::uuid, ${Number(m.seat.id)}::bigint, ${m.version}::int, ${m.preferenceRank}::int)`),
      sql`, `,
    );
    const updated = await tx.execute(sql`
      update seat_assignments a
         set seat_id = v.seat_id, version = v.version, reason = 'CENTRE_CANCELLED', preference_rank = v.rank, run_id = null, updated_at = now()
        from (values ${values}) as v(candidate_id, seat_id, version, rank)
       where a.exam_id = ${examId} and a.candidate_id = v.candidate_id and a.version = v.version - 1`);
    if ((updated.rowCount ?? 0) !== slice.length) throw new CancelError('Seat assignments changed underneath the cancellation; try again');
  }
  await emitEvents(
    tx,
    moves.map((m) => ({
      type: 'allocation.seat_assignment_changed' as const,
      examId,
      aggregateId: m.candidateId,
      aggregateVersion: m.version,
      payload: { candidateId: m.candidateId, assignmentVersion: m.version, seat: seatPayload(m.seat), reason: 'CENTRE_CANCELLED' as const, urgent: true },
    })),
  );
  logger.info({ examId, centreId, moved: moves.length, activated, byShift }, 'centre cancelled; candidates moved');
  return { centreId, alreadyCancelled: false, moved: moves.length, activated, byShift, byPreference };
}
