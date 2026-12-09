import { type Kysely, sql } from "kysely";

/**
 * `settings.alert_kept_forwarded_at`: the time of the newest kept
 * administrator alert the worker has sent off the site (SPEC.md section
 * 20.3). The worker sends every kept alert newer than it, and moves it only
 * after a send succeeds, so a restart or a failed send retries the alert.
 * It starts at the migration's time, so an upgrade sends no old alert again.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		add column alert_kept_forwarded_at timestamptz not null default now()`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings drop column alert_kept_forwarded_at`.execute(db);
}
