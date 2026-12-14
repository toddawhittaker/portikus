import { type Kysely, sql } from "kysely";

/**
 * The upload and download caps of the profile's `eth0` that the worker last
 * saw, so a worker restart is not taken for a profile change (SPEC.md sections
 * 23.6 and 24.4, ADR 0089).
 *
 * Null until the worker first stores them; the first tick after this upgrade
 * then sends every workspace's limits once, as a profile change does.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings add column profile_network_caps jsonb`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table settings drop column if exists profile_network_caps`.execute(
		db,
	);
}
