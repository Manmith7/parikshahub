import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** Local copy of each application (from application.submitted; highest version wins). */
export const candidates = pgTable(
  'candidates',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationId: uuid('application_id').notNull(),
    /** ISO string as submitted, exam clock; the allocation tie-break. */
    submittedAt: text('submitted_at').notNull(),
    districtPrefs: text('district_prefs').array().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull(),
    needsScribe: boolean('needs_scribe').notNull(),
    appVersion: integer('app_version').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

/** Fee cleared (paid or waived). Eligibility = candidate row + clearance row (R2). */
export const feeClearances = pgTable(
  'fee_clearances',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    mode: text('mode', { enum: ['PAID', 'WAIVED'] }).notNull(),
    clearedAt: timestamp('cleared_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

export const centres = pgTable(
  'centres',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    name: text('name').notNull(),
    district: text('district').notNull(),
    /** STANDBY centres are a reserve for cancellations, not used by the initial run. */
    status: text('status', { enum: ['ACTIVE', 'STANDBY', 'CANCELLED'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.centreId] })],
);

/**
 * One row per physical seat per shift. Capacity is the row count, so "never more
 * candidates than seats" (invariant 2) follows from seat_assignments.seat_id UNIQUE.
 * A scribe room is on the ground floor.
 */
export const seats = pgTable(
  'seats',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    groundFloor: boolean('ground_floor').notNull(),
    scribeRoom: boolean('scribe_room').notNull(),
  },
  (t) => [unique('seats_position_uq').on(t.examId, t.centreId, t.shift, t.seatNo)],
);

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    mode: text('mode', { enum: ['DRY_RUN', 'COMMIT'] }).notNull(),
    status: text('status', { enum: ['QUEUED', 'RUNNING', 'DONE', 'FAILED'] }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    inputHash: text('input_hash'),
    outputHash: text('output_hash'),
    stats: jsonb('stats'),
    error: text('error'),
    /** Fault injection (ALLOW_FAULTS): 'crash' makes the worker die mid-transaction once. */
    fault: text('fault'),
    requestedBy: text('requested_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('runs_exam_idx').on(t.examId, t.createdAt)],
);

/**
 * The committed allocation. Invariant 3 (exactly one seat each) is the primary key;
 * invariant 2 (no seat twice) is seat_id UNIQUE.
 */
export const seatAssignments = pgTable(
  'seat_assignments',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    seatId: bigint('seat_id', { mode: 'number' })
      .notNull()
      .unique('seat_assignments_seat_uq')
      .references(() => seats.id),
    version: integer('version').notNull(),
    reason: text('reason', { enum: ['INITIAL', 'CENTRE_CANCELLED'] }).notNull(),
    /** 1..3 = preference rank met; 0 = placed outside the candidate's preferences. */
    preferenceRank: integer('preference_rank').notNull(),
    runId: uuid('run_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);
