import { type Kysely, sql } from "kysely";

/**
 * When a project listing first found the row's directory gone; cleared when
 * it comes back. Retention deletes an empty discovered row only after it has
 * been missing long enough (SPEC.md 7.6), so every existing row starts with
 * no date and nothing is deleted on upgrade.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table projects add column missing_since timestamptz null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table projects drop column missing_since`.execute(db);
}
