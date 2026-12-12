import { type Kysely, sql } from "kysely";

/**
 * `workspaces.errored_at`: when the workspace last went into error. The
 * worker's start retries wait from it (SPEC.md section 6.3), not from
 * `updated_at`, which every browser connect moves. Rows already in error
 * take their `updated_at`, the best time there is for them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table workspaces add column errored_at timestamptz`.execute(db);
	await sql`update workspaces set errored_at = updated_at where state = 'error'`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table workspaces drop column errored_at`.execute(db);
}
