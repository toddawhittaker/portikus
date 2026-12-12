import {
	DOCKER_GHCR_ENABLED_DEFAULT,
	type EgressPolicy,
	explainHost,
	GHCR_UPSTREAM_NAMES,
	HUB_UPSTREAM_NAMES,
	type WorkspaceDockerConfig,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import { EGRESS_POLICY_COLUMNS, readSavedEgressPolicy } from "./egress-policy.js";

/**
 * The Docker config for one start: the Hub mirror only when the
 * policy lets every Hub name through, and ghcr.io only when its switch is
 * on and the policy lets its names through. Otherwise dockerd would try a
 * cache the egress gate drops.
 */
export function dockerConfigFor(
	policy: EgressPolicy,
	ghcrEnabled: boolean,
): WorkspaceDockerConfig {
	const allows = (names: readonly string[]): boolean =>
		names.every((name) => explainHost(policy, name).allowed);
	return {
		hubMirror: allows(HUB_UPSTREAM_NAMES),
		ghcr: ghcrEnabled && allows(GHCR_UPSTREAM_NAMES),
	};
}

/** Read the saved egress policy and ghcr switch, and decide the start's Docker config. */
export async function dockerStartConfig(
	db: Kysely<Database>,
): Promise<WorkspaceDockerConfig> {
	const s = await db
		.selectFrom("settings")
		.select([...EGRESS_POLICY_COLUMNS, "docker_ghcr_enabled"])
		.where("id", "=", 1)
		.executeTakeFirst();
	const policy = await readSavedEgressPolicy(db, s);
	return dockerConfigFor(policy, s?.docker_ghcr_enabled ?? DOCKER_GHCR_ENABLED_DEFAULT);
}
