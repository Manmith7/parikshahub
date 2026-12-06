import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** Who sits where (from allocation.seat_assignment_changed, highest version wins). */
export const roster = pgTable(
  'roster',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    centreId: text('centre_id').notNull(),
    district: text('district').notNull(),
    shift: integer('shift').notNull(),
    seatNo: integer('seat_no').notNull(),
    assignmentVersion: integer('assignment_version').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.candidateId] }),
    uniqueIndex('roster_roll_uq').on(t.examId, t.rollNumber),
    index('roster_place_idx').on(t.examId, t.district, t.shift),
  ],
);

/** A hub's upload unit. The manifest is fixed at creation: same id + different manifest → 409. */
export const batches = pgTable(
  'batches',
  {
    examId: text('exam_id').notNull(),
    batchId: text('batch_id').notNull(),
    hubId: text('hub_id').notNull(),
    manifestHash: text('manifest_hash').notNull(),
    sheetCount: integer('sheet_count').notNull(),
    status: text('status', { enum: ['OPEN', 'COMPLETE'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.examId, t.batchId] })],
);

/** Manifest lines. A sheet may be listed by several batches (a hub re-uploading under a new id). */
export const batchSheets = pgTable(
  'batch_sheets',
  {
    examId: text('exam_id').notNull(),
    batchId: text('batch_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    sha256: text('sha256').notNull(),
    bytes: integer('bytes').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.batchId, t.sheetId] })],
);

export const SHEET_STATUSES = ['RECEIVED', 'NEEDS_REVIEW', 'AWAITING_ATTENDANCE', 'ACCEPTED', 'FLAGGED', 'CORRUPT'] as const;

/**
 * One row per physical sheet: (exam, sheet_id) is the primary key, so a sheet uploaded any
 * number of times exists once (invariant 4). The image is content-addressed by sha256.
 * At most one ACCEPTED sheet per candidate (partial unique index).
 */
export const sheets = pgTable(
  'sheets',
  {
    examId: text('exam_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    sha256: text('sha256').notNull(),
    imageKey: text('image_key').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    firstBatchId: text('first_batch_id').notNull(),
    status: text('status', { enum: SHEET_STATUSES }).notNull(),
    rollNumber: text('roll_number'),
    candidateId: uuid('candidate_id'),
    answers: text('answers'),
    unsure: integer('unsure').array(),
    reviewed: integer('reviewed').notNull().default(0),
    flagReason: text('flag_reason'),
    /** Uploads of this sheet after the first: the duplicate counter. */
    duplicatePuts: integer('duplicate_puts').notNull().default(0),
    reviewLeaseUntil: timestamp('review_lease_until', { withTimezone: true }),
    reviewedBy: text('reviewed_by'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.sheetId] }),
    uniqueIndex('sheets_one_accepted_idx')
      .on(t.examId, t.candidateId)
      .where(sql`${t.status} = 'ACCEPTED'`),
    index('sheets_status_idx').on(t.examId, t.status),
    index('sheets_roll_idx').on(t.examId, t.rollNumber),
  ],
);

/** Attendance per candidate: last writer wins on (device_seq, marked_at), so late and reordered batches converge. */
export const attendance = pgTable(
  'attendance',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    rollNumber: text('roll_number').notNull(),
    status: text('status', { enum: ['PRESENT', 'ABSENT'] }).notNull(),
    deviceSeq: integer('device_seq').notNull(),
    markedAt: timestamp('marked_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.centreId, t.shift, t.rollNumber] })],
);

/** Attendance batches received, keyed by the centre device's sequence number (idempotent). */
export const attendanceBatches = pgTable(
  'attendance_batches',
  {
    examId: text('exam_id').notNull(),
    centreId: text('centre_id').notNull(),
    shift: integer('shift').notNull(),
    deviceSeq: integer('device_seq').notNull(),
    marks: jsonb('marks').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.centreId, t.shift, t.deviceSeq] })],
);

/** A shift is closed when every one of its sheets is decided; the accepted count is announced once. */
export const shiftClosures = pgTable(
  'shift_closures',
  {
    examId: text('exam_id').notNull(),
    shift: integer('shift').notNull(),
    acceptedCount: integer('accepted_count').notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.shift] })],
);
