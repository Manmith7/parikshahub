import { boolean, index, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** Who the candidates are (for the result documents): from application.submitted. */
export const resultCandidates = pgTable(
  'result_candidates',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    name: text('name').notNull(),
    dob: text('dob').notNull(),
    appVersion: integer('app_version').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] }), index('result_candidates_roll_idx').on(t.examId, t.rollNumber)],
);

/** Inputs the publication gate checks, recorded from events. */
export const shiftClosures = pgTable(
  'shift_closures',
  {
    examId: text('exam_id').notNull(),
    shift: integer('shift').notNull(),
    acceptedCount: integer('accepted_count').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.shift] })],
);

export const completedRuns = pgTable(
  'completed_runs',
  {
    examId: text('exam_id').notNull(),
    runId: uuid('run_id').notNull(),
    shift: integer('shift').notNull(),
    keyVersion: integer('key_version').notNull(),
    keyStage: text('key_stage').notNull(),
    sheets: integer('sheets').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.runId] })],
);

export const normVersions = pgTable(
  'norm_versions',
  {
    examId: text('exam_id').notNull(),
    id: uuid('id').notNull(),
    versionNo: integer('version_no').notNull(),
    runIds: uuid('run_ids').array().notNull(),
    objectKey: text('object_key').notNull(),
    sha256: text('sha256').notNull(),
    count: integer('count').notNull(),
    allFinal: boolean('all_final').notNull(),
    reason: text('reason').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.id] })],
);

/**
 * Result revisions, numbered per exam. Append-only (trigger): once written, only the
 * STAGED → PUBLISHED transition is allowed; a correction is always a new revision.
 */
export const revisions = pgTable(
  'revisions',
  {
    examId: text('exam_id').notNull(),
    revNo: integer('rev_no').notNull(),
    normVersionId: uuid('norm_version_id').notNull(),
    normVersionNo: integer('norm_version_no').notNull(),
    status: text('status', { enum: ['STAGED', 'PUBLISHED'] }).notNull(),
    publishAt: timestamp('publish_at', { withTimezone: true }).notNull(),
    reason: text('reason').notNull(),
    contentHash: text('content_hash').notNull(),
    objectKey: text('object_key').notNull(),
    count: integer('count').notNull(),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.examId, t.revNo] })],
);

export const meritEntries = pgTable(
  'merit_entries',
  {
    examId: text('exam_id').notNull(),
    revNo: integer('rev_no').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    shift: integer('shift').notNull(),
    raw: text('raw').notNull(),
    normalised: text('normalised').notNull(),
    rank: integer('rank').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.revNo, t.candidateId] })],
);
