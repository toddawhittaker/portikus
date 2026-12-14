import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import type { RecoveryConfig } from "./recovery.js";

/**
 * The home and Docker sizes an administrator set on the row, else the site's
 * settings (SPEC.md §19.4, §20.1). The worker seeds the settings row before
 * it runs any job, so a missing row is a fault: this throws and the job fails
 * rather than guessing a size.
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
	if (!site) {
		throw new Error("The settings row is missing, so the volume sizes are unknown.");
	}
	return {
		homeGiB: quota?.homeGiB ?? site.workspace_home_gib,
		dockerGiB: quota?.dockerGiB ?? site.workspace_docker_gib,
	};
}

/** The recovery allowance an administrator set on the row, else the default (SPEC.md §15.7). */
export function recoveryGiBOf(
	quota: { recoveryGiB?: number } | null,
	config: Pick<RecoveryConfig, "WORKSPACE_RECOVERY_SIZE_GIB">,
): number {
	return quota?.recoveryGiB ?? config.WORKSPACE_RECOVERY_SIZE_GIB;
}
