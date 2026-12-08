import { type Kysely, sql } from "kysely";

/**
 * The two incident switches an administrator can turn on (SPEC.md sections
 * 5.1 and 24.11): `audit_retention_hold` pauses the daily audit pruning, and
 * `staff_only` refuses every account that is not staff. Both start off, so an
 * upgrade changes nothing.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		add column audit_retention_hold boolean not null default false,
		add column staff_only boolean not null default false`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		drop column audit_retention_hold,
		drop column staff_only`.execute(db);
}
