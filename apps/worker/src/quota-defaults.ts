import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import type { RecoveryConfig } from "./recovery.js";

/** The settings row's column defaults, for a database the worker has not seeded yet. */
const UNSEEDED_VOLUME_GIB = { homeGiB: 25, dockerGiB: 20 };

/**
 * The home and Docker sizes an administrator set on the row, else the site's
 * settings (SPEC.md §19.4, §20.1).
 */
export async function volumeSizesOf(
	db: Kysely<Database>,
	quota: { homeGiB?: number; dockerGiB?: number } | null,
): Promise<{ homeGiB: number; dockerGiB: number }> {
	if (quota?.homeGiB !== undefined && quota.dockerGiB !== undefined) {
		return { homeGiB: quota.homeGiB, dockerGiB: quota.dockerGiB };
	}
	const site = await db
		.selectFrom("settings")
		.select(["workspace_home_gib", "workspace_docker_gib"])
		.where("id", "=", 1)
		.executeTakeFirst();
	return {
		homeGiB: quota?.homeGiB ?? site?.workspace_home_gib ?? UNSEEDED_VOLUME_GIB.homeGiB,
		dockerGiB:
			quota?.dockerGiB ?? site?.workspace_docker_gib ?? UNSEEDED_VOLUME_GIB.dockerGiB,
	};
}

/** The recovery allowance an administrator set on the row, else the default (SPEC.md §15.7). */
export function recoveryGiBOf(
	quota: { recoveryGiB?: number } | null,
	config: Pick<RecoveryConfig, "WORKSPACE_RECOVERY_SIZE_GIB">,
): number {
	return quota?.recoveryGiB ?? config.WORKSPACE_RECOVERY_SIZE_GIB;
}
