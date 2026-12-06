import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** Local copy of what goes on a card from the application (name, photo). */
export const cardCandidates = pgTable(
  'card_candidates',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    name: text('name'),
    appVersion: integer('app_version').notNull().default(0),
    photoKey: text('photo_key'),
    photoSha256: text('photo_sha256'),
    photoVersion: integer('photo_version').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

/** Local copy of the candidate's seat (from allocation.seat_assignment_changed; highest version wins). */
export const cardSeats = pgTable(
  'card_seats',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    assignmentVersion: integer('assignment_version').notNull(),
    seat: jsonb('seat').notNull(),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);

/** Cards are released per exam; after release, any input change regenerates the card at once. */
export const releases = pgTable('releases', {
  examId: text('exam_id').primaryKey(),
  releasedAt: timestamp('released_at', { withTimezone: true }).notNull().defaultNow(),
  requestedBy: text('requested_by'),
});

/**
 * Card versions. At most one *current* card (PENDING or READY) per candidate, enforced by a
 * partial unique index: a candidate can never hold two valid cards. A new version supersedes
 * the old one in the same transaction it is created in.
 */
export const cards = pgTable(
  'cards',
  {
    id: uuid('id').primaryKey(),
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    version: integer('version').notNull(),
    /** md5 over everything printed on the card; same inputs → no new version. */
    inputsHash: text('inputs_hash').notNull(),
    status: text('status', { enum: ['PENDING', 'READY', 'SUPERSEDED'] }).notNull(),
    reason: text('reason', { enum: ['RELEASE', 'PHOTO_CHANGED', 'SEAT_CHANGED', 'DETAILS_CHANGED'] }).notNull(),
    priority: text('priority', { enum: ['BULK', 'URGENT'] }).notNull(),
    objectKey: text('object_key'),
    sha256: text('sha256'),
    renders: integer('renders').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    readyAt: timestamp('ready_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('cards_version_uq').on(t.examId, t.candidateId, t.version),
    uniqueIndex('cards_one_current_idx')
      .on(t.examId, t.candidateId)
      .where(sql`${t.status} in ('PENDING','READY')`),
    index('cards_pending_idx').on(t.examId, t.id).where(sql`${t.status} = 'PENDING'`),
  ],
);
