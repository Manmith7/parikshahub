import { boolean, date, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** One application per candidate per exam. */
export const applications = pgTable(
  'applications',
  {
    examId: text('exam_id').notNull(),
    candidateId: uuid('candidate_id').notNull(),
    applicationId: uuid('application_id').notNull().unique(),
    name: text('name').notNull(),
    dob: date('dob', { mode: 'string' }).notNull(),
    phone: text('phone').notNull(),
    whatsappOptIn: boolean('whatsapp_opt_in').notNull().default(false),
    districtPrefs: text('district_prefs').array().notNull(),
    needsGroundFloor: boolean('needs_ground_floor').notNull().default(false),
    needsScribe: boolean('needs_scribe').notNull().default(false),
    deptPrefs: text('dept_prefs').array().notNull(),
    feeWaiver: boolean('fee_waiver').notNull().default(false),
    /** Application time on the exam clock: allocation orders by it. */
    submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'string' }).notNull(),
    version: integer('version').notNull().default(1),
    photoKey: text('photo_key'),
    photoSha256: text('photo_sha256'),
    photoVersion: integer('photo_version').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.examId, t.candidateId] })],
);
