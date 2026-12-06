import { and, eq, inArray, sql } from 'drizzle-orm';
import { type Tx, emitEvent, emitEvents, logger } from '@ph/common';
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
      payload: { candidateId: m.candidateId, assignmentVersion: m.version, seat: seatPayload(m.seat), reason: 'CENTRE_CANCELLED' as const, priority: 'URGENT' as const },
    })),
  );
  logger.info({ examId, centreId, moved: moves.length, activated, byShift }, 'centre cancelled; candidates moved');
  return { centreId, alreadyCancelled: false, moved: moves.length, activated, byShift, byPreference };
}

/**
 * A candidate who becomes eligible after the allocation was committed (their fee callback
 * arrived late, or their application event did) gets a seat of their own at once, by the same
 * rules, on a free seat; nobody else moves. Without this they would hold no seat (invariant 3).
 * If no suitable seat is free, an operator is alerted to add capacity.
 */
export async function placeLate(tx: Tx, examId: string, candidateId: string): Promise<'placed' | 'not-eligible' | 'not-committed' | 'has-seat' | 'no-seat'> {
  const committed = async () => (await tx.execute(sql`select 1 from seat_assignments where exam_id = ${examId} limit 1`)).rows.length > 0;
  if (!(await committed())) {
    // Before the commit, a shared lock is enough and lets bulk imports run in parallel: the
    // commit takes the exclusive lock, so it waits for this transaction and then sees its rows.
    await tx.execute(sql`select pg_advisory_xact_lock_shared(727100, hashtext(${examId}))`);
    if (!(await committed())) return 'not-committed';
    // The commit finished while we waited; retry the event, which then takes the placement path.
    throw new Error('allocation was committed while this event was being handled; retrying');
  }
  await lockExam(tx, examId);
  const has = await tx.execute(sql`select 1 from seat_assignments where exam_id = ${examId} and candidate_id = ${candidateId}`);
  if (has.rows.length) return 'has-seat';
  const who = await tx.execute(sql`
    select c.candidate_id, c.submitted_at, c.district_prefs, c.needs_ground_floor, c.needs_scribe
      from candidates c join fee_clearances f on f.exam_id = c.exam_id and f.candidate_id = c.candidate_id
     where c.exam_id = ${examId} and c.candidate_id = ${candidateId}`);
  const c = who.rows[0] as unknown as Omit<Affected, 'version' | 'shift'> | undefined;
  if (!c) return 'not-eligible';
  const freeRes = await tx.execute(sql`
    select s.id, s.centre_id, c.name as centre_name, c.district, s.shift, s.seat_no, s.ground_floor, s.scribe_room
      from seats s join centres c on c.exam_id = s.exam_id and c.centre_id = s.centre_id
     where s.exam_id = ${examId} and c.status = 'ACTIVE'
       and not exists (select 1 from seat_assignments a where a.seat_id = s.id)`);
  const free = freeRes.rows as unknown as SeatRow[];
  const result = allocate(
    [{ id: c.candidate_id, submittedAt: c.submitted_at, prefs: c.district_prefs, needsGroundFloor: c.needs_ground_floor, needsScribe: c.needs_scribe }],
    toSlots(free),
  );
  const a = result.assignments[0];
  if (!a) {
    await emitEvent(tx, {
      type: 'ops.alert',
      examId,
      aggregateId: candidateId,
      payload: { severity: 'critical', source: 'allocation', code: 'NO_SEAT_FOR_LATE_CANDIDATE', message: `No suitable free seat for late-eligible candidate ${candidateId}; add capacity`, details: { candidateId } },
    });
    return 'no-seat';
  }
  const seat = free.find((s) => s.centre_id === a.centreId && s.shift === a.shift && s.seat_no === a.seatNo)!;
  await tx.execute(sql`
    insert into seat_assignments (exam_id, candidate_id, seat_id, version, reason, preference_rank, run_id)
    values (${examId}, ${candidateId}, ${Number(seat.id)}, 1, 'INITIAL', ${a.preferenceRank}, null)`);
  await emitEvent(tx, {
    type: 'allocation.seat_assignment_changed',
    examId,
    aggregateId: candidateId,
    aggregateVersion: 1,
    payload: { candidateId, assignmentVersion: 1, seat: seatPayload(seat), reason: 'INITIAL', priority: 'URGENT' },
  });
  logger.info({ examId, candidateId, centreId: a.centreId, shift: a.shift }, 'late-eligible candidate placed');
  return 'placed';
}
