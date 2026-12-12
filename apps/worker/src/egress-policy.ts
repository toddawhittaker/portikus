import {
	type EgressMode,
	type EgressPolicy,
	EgressPresetId,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";

/** The `settings` columns that hold the saved egress policy; select them, then pass the row. */
export const EGRESS_POLICY_COLUMNS = [
	"egress_mode",
	"egress_presets",
	"egress_ports",
] as const;

export interface EgressPolicySettings {
	egress_mode: EgressMode;
	egress_presets: string[];
	egress_ports: number[];
}

/**
 * The saved egress policy: the settings row plus the host, range and
 * blocked-site lists. With no row the site is in open mode with nothing
 * listed. A preset the code does not know is dropped (ADR 0038).
 */
export async function readSavedEgressPolicy(
	db: Kysely<Database>,
	settings: EgressPolicySettings | undefined,
): Promise<EgressPolicy> {
	const entries = await db
		.selectFrom("egress_entries")
		.select(["kind", "value", "label"])
		.execute();
	const blockedSites = await db
		.selectFrom("egress_blocked_entries")
		.select(["value", "label"])
		.execute();
	return {
		mode: settings?.egress_mode ?? "open",
		presets: (settings?.egress_presets ?? []).filter(
			(p): p is EgressPresetId => EgressPresetId.safeParse(p).success,
		),
		ports: settings?.egress_ports ?? [],
		entries,
		blockedSites,
	};
}
