import { type Kysely, sql } from "kysely";

/**
 * The restore notice an administrator sees after a whole-server restore
 * (SPEC.md 24.9). A restore cannot add columns to the dump it loads, so it
 * leaves a marker file and the API copies it here on start; every column
 * starts empty, so an upgrade shows no notice.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		add column restore_id uuid null,
		add column restore_backup_date timestamptz null,
		add column restored_at timestamptz null,
		add column restore_dismissed_at timestamptz null,
		add column restore_dismissed_by uuid null references users(id) on delete set null`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		drop column restore_dismissed_by,
		drop column restore_dismissed_at,
		drop column restored_at,
		drop column restore_backup_date,
		drop column restore_id`.execute(db);
}
