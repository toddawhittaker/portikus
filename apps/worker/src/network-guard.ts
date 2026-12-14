import {
	GUARD_SAMPLE_SECONDS,
	type NetworkThrottle,
	type NetworkThrottleDirection,
	THROTTLE_LIFTED_TITLE,
	type UsageSample,
	usageOverWindow,
} from "@portikus/contracts";
import {
	type Database,
	notifyAdministrators,
	recordAudit,
	recordNotification,
} from "@portikus/db";
import type { Logger } from "@portikus/observability";
import { type Kysely, type Selectable, sql } from "kysely";

/** The `settings` columns the network guard reads (SPEC.md section 19.4). */
export const NETWORK_GUARD_COLUMNS = [
	"network_guard_enabled",
	"network_guard_window_minutes",
	"network_guard_up_threshold_mbit",
	"network_guard_down_threshold_mbit",
	"network_throttle_up_mbit",
	"network_throttle_down_mbit",
	"network_guard_lift_minutes",
] as const;

export type NetworkGuardSettings = Pick<
	Selectable<Database["settings"]>,
	(typeof NETWORK_GUARD_COLUMNS)[number]
>;

/** A stored usage sample as the shared usage maths reads it (ADR 0089). */
export function usageSampleOf(row: {
	observed_at: Date;
	cpu_usage_ns: string;
	boot_marker: string | null;
	cpu_limit: number;
	rx_bytes: string | null;
	tx_bytes: string | null;
}): UsageSample {
	return {
		observedAt: row.observed_at,
		bootMarker: row.boot_marker,
		cpuUsageNs: BigInt(row.cpu_usage_ns),
		cpuLimit: row.cpu_limit,
		rxBytes: row.rx_bytes === null ? null : BigInt(row.rx_bytes),
		txBytes: row.tx_bytes === null ? null : BigInt(row.tx_bytes),
	};
}

/** Round to one decimal place for the stored average. */
function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

const THROTTLED_TITLE = "Your workspace's network was slowed";

/**
 * The guard's one-line description of a throttle for notices: which
 * directions, and the rate each is held to.
 */
function slowedTo(throttle: NetworkThrottle): string {
	const parts: string[] = [];
	if (throttle.up) parts.push(`${throttle.up.rateMbit} Mbit/s up`);
	if (throttle.down) parts.push(`${throttle.down.rateMbit} Mbit/s down`);
	return parts.join(" and ");
}

/**
 * Judge one running workspace's network use after its sample is written
 * (SPEC.md section 19.4, ADR 0089): lift a throttle once each slowed
 * direction has been quiet, or throttle the direction whose average over the
 * guard window is above its threshold. Never deletes samples: the CPU guard
 * reads the same table.
 */
export async function judgeNetwork(
	db: Kysely<Database>,
	logger: Logger,
	workspace: { id: string; network_throttle: NetworkThrottle | null },
	settings: NetworkGuardSettings,
	at: Date,
): Promise<void> {
	if (workspace.network_throttle) {
		await judgeNetworkLift(
			db,
			logger,
			workspace.id,
			workspace.network_throttle,
			settings,
			at,
		);
	} else if (settings.network_guard_enabled) {
		await judgeNetworkTrip(db, logger, workspace.id, settings, at);
	}
}

/**
 * The workspace's samples from just before `minutes` ago (an anchor) up to
 * `at`, ascending; with `since`, none taken before it.
 */
async function loadSamples(
	db: Kysely<Database>,
	id: string,
	since: Date | null,
	minutes: number,
	at: Date,
): Promise<UsageSample[]> {
	const from = new Date(
		at.getTime() - (minutes * 60 + 2 * GUARD_SAMPLE_SECONDS) * 1000,
	);
	let query = db
		.selectFrom("workspace_usage_samples")
		.select([
			"observed_at",
			"cpu_usage_ns",
			"boot_marker",
			"cpu_limit",
			"rx_bytes",
			"tx_bytes",
		])
		.where("workspace_id", "=", id)
		.where("observed_at", ">=", from)
		.where("observed_at", "<=", at);
	if (since) query = query.where("observed_at", ">=", since);
	const rows = await query.orderBy("observed_at", "asc").orderBy("id", "asc").execute();
	return rows.map(usageSampleOf);
}

function tripped(
	averageMbit: number | null,
	thresholdMbit: number,
	rateMbit: number,
): NetworkThrottleDirection | null {
	if (averageMbit === null || !(averageMbit > thresholdMbit)) return null;
	return { averageMbit: round1(averageMbit), thresholdMbit, rateMbit };
}

/** The directions above their thresholds over the window, or null when none is. */
function overThresholds(
	samples: UsageSample[],
	settings: NetworkGuardSettings,
	at: Date,
): Pick<NetworkThrottle, "up" | "down"> | null {
	const window = usageOverWindow(samples, at, settings.network_guard_window_minutes);
	if (!window || window.short) return null;
	const up = tripped(
		window.upMbit,
		settings.network_guard_up_threshold_mbit,
		settings.network_throttle_up_mbit,
	);
	const down = tripped(
		window.downMbit,
		settings.network_guard_down_threshold_mbit,
		settings.network_throttle_down_mbit,
	);
	return up || down ? { up, down } : null;
}

/** When the workspace's latest network throttle was lifted, if ever. */
async function lastLiftAt(db: Kysely<Database>, id: string): Promise<Date | null> {
	const row = await db
		.selectFrom("audit_events")
		.select("at")
		.where("target", "=", id)
		.where("action", "=", "workspace.network_throttle_lifted")
		.orderBy("id", "desc")
		.limit(1)
		.executeTakeFirst();
	return row ? new Date(row.at) : null;
}

async function judgeNetworkTrip(
	db: Kysely<Database>,
	logger: Logger,
	id: string,
	settings: NetworkGuardSettings,
	at: Date,
): Promise<void> {
	const windowMinutes = settings.network_guard_window_minutes;
	let over = overThresholds(
		await loadSamples(db, id, null, windowMinutes, at),
		settings,
		at,
	);
	if (!over) return;
	// A lift deletes no samples, so use from before it must not trip again at once.
	const liftedAt = await lastLiftAt(db, id);
	if (liftedAt && liftedAt.getTime() > at.getTime() - windowMinutes * 60_000) {
		over = overThresholds(
			await loadSamples(db, id, liftedAt, windowMinutes, at),
			settings,
			at,
		);
		if (!over) return;
	}
	const { up, down } = over;

	const throttle: NetworkThrottle = { at: at.toISOString(), windowMinutes, up, down };
	const written = await db.transaction().execute(async (trx) => {
		const updated = await trx
			.updateTable("workspaces")
			.set({ network_throttle: JSON.stringify(throttle) })
			.where("id", "=", id)
			.where("state", "=", "running")
			.where("network_throttle", "is", null)
			.returning("owner_user_id")
			.executeTakeFirst();
		if (!updated) return false;
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.network_throttled",
			result: "ok",
			metadata: { windowMinutes, up, down },
		});
		await recordNotification(trx, updated.owner_user_id, {
			tone: "warning",
			title: THROTTLED_TITLE,
			body: `It used the network heavily for ${windowMinutes} minutes, so it was slowed to ${slowedTo(throttle)}. It goes back to full speed after a quiet spell, or when it stops.`,
		});
		// No name: the text may reach the model when alerts are explained (SPEC.md section 20.4).
		await notifyAdministrators(trx, {
			tone: "warning",
			title: "A student's workspace was slowed for heavy network use",
			body: `It was slowed to ${slowedTo(throttle)}. The Workspaces tab shows whose it is, and its detail panel can lift the throttle.`,
		});
		return true;
	});
	if (written) {
		logger.info(
			{ workspaceId: id, upMbit: up?.averageMbit, downMbit: down?.averageMbit },
			"network throttled",
		);
	}
}

/** Below half the rate: a throttled workspace can always reach its rate, so the rate itself never lifts. */
function quiet(
	average: number | null,
	direction: NetworkThrottleDirection | null,
): boolean {
	if (!direction) return true;
	return average !== null && average < direction.rateMbit / 2;
}

async function judgeNetworkLift(
	db: Kysely<Database>,
	logger: Logger,
	id: string,
	throttle: NetworkThrottle,
	settings: NetworkGuardSettings,
	at: Date,
): Promise<void> {
	const minutes = settings.network_guard_lift_minutes;
	const samples = await loadSamples(db, id, new Date(throttle.at), minutes, at);
	const window = usageOverWindow(samples, at, minutes);
	if (!window || window.short) return;
	if (!quiet(window.upMbit, throttle.up) || !quiet(window.downMbit, throttle.down))
		return;

	const lifted = await db.transaction().execute(async (trx) => {
		const updated = await trx
			.updateTable("workspaces")
			.set({ network_throttle: null })
			.where("id", "=", id)
			.where(sql<string>`network_throttle->>'at'`, "=", throttle.at)
			.returning("owner_user_id")
			.executeTakeFirst();
		if (!updated) return false;
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.network_throttle_lifted",
			result: "ok",
			metadata: {
				reason: "idle",
				upMbit: window.upMbit === null ? null : round1(window.upMbit),
				downMbit: window.downMbit === null ? null : round1(window.downMbit),
			},
		});
		await recordNotification(trx, updated.owner_user_id, {
			tone: "success",
			title: THROTTLE_LIFTED_TITLE,
			body: "It was quiet long enough, so its network limit was lifted.",
		});
		return true;
	});
	if (lifted) logger.info({ workspaceId: id }, "network throttle lifted");
}
