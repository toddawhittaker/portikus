import { type Kysely, sql } from "kysely";

/**
 * Clear `workspaces.limits_applied` wherever limits are set (SPEC.md
 * sections 19.4 and 24.4). A bandwidth cap is the instance's own eth0, a copy
 * of the profile's from when it was applied; a copy from before the profile
 * set IPv6 filtering fails the start check. The worker sets limits only when
 * `limits_config` differs from `limits_applied`, so this makes its next sweep
 * write every workspace's limits again from the current profile. Nothing to
 * undo: the down step leaves the sweep's result as it is.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`update workspaces set limits_applied = null
		where limits_config is not null`.execute(db);
}

export async function down(_db: Kysely<unknown>): Promise<void> {}
