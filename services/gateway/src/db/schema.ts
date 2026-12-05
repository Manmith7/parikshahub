import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export { inbox, outbox, scheduledTasks } from '@ph/common/schema';

/** Identities for every role. Candidates register here; their user id is their applicant id. */
export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  /** Login id, stored lower-case. */
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull(),
  displayName: text('display_name').notNull(),
  deptId: text('dept_id'),
  hubId: text('hub_id'),
  centreId: text('centre_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Token-signing keys, generated on first boot: no key material lives in the repository. */
export const signingKeys = pgTable('signing_keys', {
  kid: text('kid').primaryKey(),
  privateJwk: jsonb('private_jwk').notNull(),
  publicJwk: jsonb('public_jwk').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
