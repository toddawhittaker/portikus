import {
	type AdminWorkspaceUsage,
	GUARD_SAMPLE_SECONDS,
	type HealthSample,
	USAGE_WINDOW_MINUTES,
	type UsageSample,
	usageOverWindow,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";

/**
 * How far back the Users list reads samples. A window is measured back from
 * the newest sample, which may be two sample intervals old, and starts at the
 * newest sample at or before that, which may lie another interval earlier
 * (SPEC.md section 20.1). So: the longest window plus three intervals.
 */
const USAGE_LOOKBACK_MINUTES =
	Math.max(...USAGE_WINDOW_MINUTES.map(Number)) + (3 * GUARD_SAMPLE_SECONDS) / 60;

type Host = NonNullable<HealthSample["host"]>;

/** Every workspace's guard samples newer than the lookback, ascending, in one query. */
export async function loadUsageSamples(
	db: Kysely<Database>,
	at: Date,
): Promise<Map<string, UsageSample[]>> {
	const since = new Date(at.getTime() - USAGE_LOOKBACK_MINUTES * 60_000);
	const rows = await db
		.selectFrom("workspace_usage_samples")
		.select([
			"workspace_id",
			"observed_at",
			"boot_marker",
			"cpu_usage_ns",
			"cpu_limit",
			"rx_bytes",
			"tx_bytes",
		])
		.where("observed_at", ">", since)
		.orderBy("workspace_id")
		.orderBy("observed_at")
		.orderBy("id")
		.execute();
	const byWorkspace = new Map<string, UsageSample[]>();
	for (const row of rows) {
		const list = byWorkspace.get(row.workspace_id) ?? [];
		list.push({
			observedAt: new Date(row.observed_at),
			bootMarker: row.boot_marker,
			cpuUsageNs: BigInt(row.cpu_usage_ns),
			cpuLimit: row.cpu_limit,
			rxBytes: row.rx_bytes === null ? null : BigInt(row.rx_bytes),
			txBytes: row.tx_bytes === null ? null : BigInt(row.tx_bytes),
		});
		byWorkspace.set(row.workspace_id, list);
	}
	return byWorkspace;
}

/** The instance's thin-volume use from the host snapshot, or null when it has none. */
function storageOf(
	host: Host | null,
	instanceName: string | null,
): AdminWorkspaceUsage["storage"] {
	if (!host || instanceName === null) return null;
	const volumes = host.volumes?.[instanceName];
	if (!volumes) return null;
	return {
		...volumes,
		totalBytes:
			volumes.rootBytes +
			volumes.homeBytes +
			volumes.dockerBytes +
			volumes.recoveryBytes,
		observedAt: host.observedAt,
	};
}

/**
 * One workspace's usage for the Users list: all three windows, and its
 * thin-volume use from the newest host snapshot, null when that has none for
 * the instance (the host reports volumes only while its status file is fresh).
 */
export function workspaceUsage(
	samples: readonly UsageSample[],
	host: Host | null,
	instanceName: string | null,
	at: Date,
): AdminWorkspaceUsage {
	return {
		windows: {
			"1": usageOverWindow(samples, at, 1),
			"5": usageOverWindow(samples, at, 5),
			"15": usageOverWindow(samples, at, 15),
		},
		storage: storageOf(host, instanceName),
	};
}
