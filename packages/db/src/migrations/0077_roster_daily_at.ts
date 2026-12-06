import { type Kysely, sql } from "kysely";

/**
 * When the daily roster sync last tried a course (SPEC.md section 5.2). The
 * daily job alone sets it, so a sync an instructor starts by hand, failed or
 * not, never stops that day's daily attempt or its count toward the
 * two-day alert.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table lti_contexts add column roster_daily_at timestamptz null`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table lti_contexts drop column roster_daily_at`.execute(db);
}
