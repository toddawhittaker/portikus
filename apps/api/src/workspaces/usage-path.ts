import { USAGE_CPU_LIMIT_PARAM } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";

/**
 * The agent's usage path with the workspace's CPU limit, which the agent
 * cannot see for itself (SPEC.md section 19.4).
 */
export async function agentUsagePath(
	db: Kysely<Database>,
	workspaceId: string,
): Promise<string> {
	const row = await db
		.selectFrom("workspaces")
		.select((eb) => [
			"limits_applied",
			eb
				.selectFrom("settings")
				.select("workspace_cpu")
				.where("id", "=", 1)
				.as("workspace_cpu"),
		])
		.where("id", "=", workspaceId)
		.executeTakeFirst();
	// What the instance has, else what the limits sync will give it.
	const limit = row?.limits_applied?.cpu ?? row?.workspace_cpu;
	return limit ? `/usage?${USAGE_CPU_LIMIT_PARAM}=${limit}` : "/usage";
}
