import { type Kysely, sql } from "kysely";

/**
 * Whether the newer-Incus alert is currently raised (SPEC.md section 24.4),
 * so a worker restart does not announce it again.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings
		add column alert_incus_raised boolean not null default false`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings drop column alert_incus_raised`.execute(db);
}
