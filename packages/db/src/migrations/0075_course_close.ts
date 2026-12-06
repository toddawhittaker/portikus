import { type Kysely, sql } from "kysely";

/**
 * Closing a course and removing a member for good (SPEC.md sections 5.2 and
 * 7, issues #2415 and #2467). A closed course keeps its rows; `closed_at`
 * and `closed_by` mark it. `roster_failed_days` counts consecutive days the
 * daily roster sync failed, for the two-day alert. A removed member's mark is
 * a row of its own, so the remove route deletes the membership and writes
 * the mark in one transaction and no existing membership query needs a new
 * filter; a later launch sees the mark and signs the person in without a
 * membership until an instructor lifts it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table lti_contexts
		add column closed_at timestamptz null,
		add column closed_by uuid null references users(id) on delete set null,
		add column roster_failed_days smallint not null default 0`.execute(db);
	await sql`create table lti_membership_removals (
		context_id uuid not null references lti_contexts(id) on delete cascade,
		user_id uuid not null references users(id) on delete cascade,
		removed_at timestamptz not null default now(),
		removed_by uuid null references users(id) on delete set null,
		primary key (context_id, user_id)
	)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop table lti_membership_removals`.execute(db);
	await sql`alter table lti_contexts
		drop column closed_at,
		drop column closed_by,
		drop column roster_failed_days`.execute(db);
}
