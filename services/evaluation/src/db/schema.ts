import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** Accepted sheets (from scan.sheet_accepted). One per sheet and one per candidate. */
export const responses = pgTable(
  'responses',
  {
    examId: text('exam_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    rollNumber: text('roll_number').notNull(),
    shift: integer('shift').notNull(),
    answers: text('answers').notNull(),
    imageKey: text('image_key').notNull(),
    imageSha256: text('image_sha256').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.examId, t.sheetId] }),
    uniqueIndex('responses_candidate_uq').on(t.examId, t.candidateId),
    index('responses_shift_idx').on(t.examId, t.shift, t.sheetId),
  ],
);

/** Answer keys: one numbered version per shift; immutable once written (trigger in 0002). */
export const answerKeys = pgTable(
  'answer_keys',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    shift: integer('shift').notNull(),
    version: integer('version').notNull(),
    stage: text('stage', { enum: ['PROVISIONAL', 'FINAL'] }).notNull(),
    /** 150 × {accepted: string[], dropped: boolean}. */
    entries: jsonb('entries').notNull(),
    reason: text('reason').notNull(),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('answer_keys_version_uq').on(t.examId, t.shift, t.version)],
);

/** Scoring a whole shift against one key version, cut into chunks. */
export const scoringRuns = pgTable(
  'scoring_runs',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    shift: integer('shift').notNull(),
    keyId: uuid('key_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    keyStage: text('key_stage', { enum: ['PROVISIONAL', 'FINAL'] }).notNull(),
    status: text('status', { enum: ['RUNNING', 'DONE', 'SUPERSEDED'] }).notNull(),
    chunkCount: integer('chunk_count').notNull(),
    sheetCount: integer('sheet_count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [index('scoring_runs_shift_idx').on(t.examId, t.shift, t.createdAt)],
);

export const scoringChunks = pgTable(
  'scoring_chunks',
  {
    runId: uuid('run_id').notNull(),
    chunkNo: integer('chunk_no').notNull(),
    sheetIds: text('sheet_ids').array().notNull(),
    /** Times a worker started this chunk: more than 1 means a worker died or a job was redelivered. */
    attempts: integer('attempts').notNull().default(0),
    doneAt: timestamp('done_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.runId, t.chunkNo] })],
);

/** (run, sheet) is the primary key: a sheet is scored at most once per run, however often a chunk is redelivered. */
export const sheetScores = pgTable(
  'sheet_scores',
  {
    examId: text('exam_id').notNull(),
    runId: uuid('run_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    quarters: integer('quarters').notNull(),
    correct: integer('correct').notNull(),
    wrong: integer('wrong').notNull(),
    blank: integer('blank').notNull(),
    invalid: integer('invalid').notNull(),
    dropped: integer('dropped').notNull(),
    outcome: text('outcome').notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.sheetId] }), index('sheet_scores_candidate_idx').on(t.examId, t.candidateId)],
);

/** A normalisation over the latest completed run of every shift. Numbered per exam. */
export const normalisationVersions = pgTable(
  'normalisation_versions',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    versionNo: integer('version_no').notNull(),
    runIds: uuid('run_ids').array().notNull(),
    allFinal: boolean('all_final').notNull(),
    stats: jsonb('stats').notNull(),
    reason: text('reason').notNull(),
    objectKey: text('object_key').notNull(),
    sha256: text('sha256').notNull(),
    count: integer('count').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('normalisation_versions_no_uq').on(t.examId, t.versionNo)],
);

export const normalisedMarks = pgTable(
  'normalised_marks',
  {
    normId: uuid('norm_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    shift: integer('shift').notNull(),
    runId: uuid('run_id').notNull(),
    sheetId: text('sheet_id').notNull(),
    raw: text('raw').notNull(),
    normalised: text('normalised').notNull(),
  },
  (t) => [primaryKey({ columns: [t.normId, t.candidateId] })],
);

/**
 * Objections to a provisional key: one question each, ₹100 each (paid in the payment service).
 * One per candidate per question. Only paid objections are judged; UPHELD is final, so a
 * refund is asked for at most once; a REJECTED one can still be upheld by a later final key.
 */
export const objections = pgTable(
  'objections',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    shift: integer('shift').notNull(),
    question: integer('question').notNull(),
    claimed: text('claimed').notNull(),
    /** The provisional key version the objection was raised against. */
    keyVersion: integer('key_version').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    status: text('status', { enum: ['AWAITING_PAYMENT', 'PAID', 'UPHELD', 'REJECTED'] }).notNull(),
    orderId: uuid('order_id'),
    paidAt: timestamp('paid_at', { withTimezone: true }),
    decidedKeyVersion: integer('decided_key_version'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('objections_one_per_question_uq').on(t.examId, t.candidateId, t.question),
    index('objections_shift_status_idx').on(t.examId, t.shift, t.status),
  ],
);
