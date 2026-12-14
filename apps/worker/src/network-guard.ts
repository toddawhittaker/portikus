import {
	GUARD_SAMPLE_SECONDS,
	NetworkThrottle,
	type NetworkThrottleDirection,
	THROTTLE_LIFTED_TITLE,
	type UsageSample,
} from "@portikus/contracts";
import {
	type Database,
	notifyAdministrators,
	recordAudit,
	recordNotification,
} from "@portikus/db";
import type { Logger } from "@portikus/observability";
import { type Kysely, type Selectable, sql } from "kysely";
import { type NetworkCaps, networkOverWindow, usageSampleOf } from "./usage-sum.js";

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

/** Round to one decimal place for the stored average. */
function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

const THROTTLED_TITLE = "Your workspace's network was slowed";
const PART_LIFTED_TITLE = "Part of your workspace's network is back to full speed";

type Direction = "up" | "down";
const DIRECTIONS: readonly Direction[] = ["up", "down"];

/** Which directions are slowed, and the rate each is held to, for notices. */
function slowedTo(slowed: Pick<NetworkThrottle, Direction>): string {
	const parts: string[] = [];
	if (slowed.up) parts.push(`${slowed.up.rateMbit} Mbit/s up`);
	if (slowed.down) parts.push(`${slowed.down.rateMbit} Mbit/s down`);
	return parts.join(" and ");
}

/**
 * A reader for `workspaces.network_throttle` that treats an unreadable value
 * as no throttle, so it never stops the rest of a tick, and logs it once per
 * workspace for the life of the process rather than on every tick.
 */
export function createThrottleReader(
	logger: Logger,
): (workspaceId: string, raw: unknown) => NetworkThrottle | null {
	const logged = new Set<string>();
	return (workspaceId, raw) => {
		const parsed = NetworkThrottle.nullable().safeParse(raw);
		if (parsed.success) return parsed.data;
		if (!logged.has(workspaceId)) {
			logged.add(workspaceId);
			logger.error(
				{ workspaceId, errorCode: "NETWORK_THROTTLE_INVALID" },
				"network throttle unreadable, treated as none",
			);
		}
		return null;
	};
}

/** When a slowed direction tripped: its own time, or the throttle's in older rows. */
function trippedAt(throttle: NetworkThrottle, direction: Direction): string {
	return throttle[direction]?.at ?? throttle.at;
}

/**
 * Judge one running workspace's network use after its sample is written
 * (SPEC.md section 19.4, ADR 0089). Each direction is judged on its own: a
 * slowed one lifts once it has been quiet, and one not slowed is throttled
 * when its average over the guard window is above its threshold, even while
 * the other is slowed. With the guard off, a throttle is lifted, as its
 * setting promises. Never deletes samples: the CPU guard reads the same
 * table.
 */
export async function judgeNetwork(
	db: Kysely<Database>,
	logger: Logger,
	workspace: {
		id: string;
		network_throttle: NetworkThrottle | null;
		/** The caps in force on the instance, the throttle included. */
		caps: NetworkCaps;
	},
	settings: NetworkGuardSettings,
	at: Date,
): Promise<void> {
	const { id, caps } = workspace;
	const throttle = workspace.network_throttle;
	if (!settings.network_guard_enabled) {
		if (throttle) await liftDisabled(db, logger, id, throttle);
		return;
	}
	if (throttle) await judgeNetworkLift(db, logger, id, caps, throttle, settings, at);
	const free = DIRECTIONS.filter((d) => !throttle?.[d]);
	if (free.length > 0) await judgeNetworkTrip(db, logger, id, caps, free, settings, at);
}

/** Lift a throttle once the guard is turned off, as its setting promises. */
async function liftDisabled(
	db: Kysely<Database>,
	logger: Logger,
	id: string,
	throttle: NetworkThrottle,
): Promise<void> {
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
			metadata: { reason: "guard_disabled" },
		});
		await recordNotification(trx, updated.owner_user_id, {
			tone: "success",
			title: THROTTLE_LIFTED_TITLE,
			body: "The network guard was turned off, so its network limit was lifted.",
		});
		return true;
	});
	if (lifted) logger.info({ workspaceId: id }, "network throttle lifted, guard off");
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

/**
 * When the direction was last lifted, if ever: a lift that names directions
 * lifted only those; one that names none (an administrator's, a stop) lifted both.
 */
async function lastLiftAt(
	db: Kysely<Database>,
	id: string,
	direction: Direction,
): Promise<Date | null> {
	const row = await db
		.selectFrom("audit_events")
		.select("at")
		.where("target", "=", id)
		.where("action", "=", "workspace.network_throttle_lifted")
		.where(
			sql<boolean>`(metadata->'directions' is null or metadata->'directions' @> to_jsonb(${direction}::text))`,
		)
		.orderBy("id", "desc")
		.limit(1)
		.executeTakeFirst();
	return row ? new Date(row.at) : null;
}

/** The direction's average over the window, counting no use from before its last lift. */
async function windowAverage(
	db: Kysely<Database>,
	id: string,
	caps: NetworkCaps,
	direction: Direction,
	minutes: number,
	at: Date,
): Promise<number | null> {
	// A lift deletes no samples, so use from before it must not trip again at once.
	const liftedAt = await lastLiftAt(db, id, direction);
	const since =
		liftedAt && liftedAt.getTime() > at.getTime() - minutes * 60_000 ? liftedAt : null;
	const window = networkOverWindow(
		await loadSamples(db, id, since, minutes, at),
		at,
		minutes,
		caps,
	);
	if (!window) return null;
	return direction === "up" ? window.upMbit : window.downMbit;
}

async function judgeNetworkTrip(
	db: Kysely<Database>,
	logger: Logger,
	id: string,
	caps: NetworkCaps,
	free: readonly Direction[],
	settings: NetworkGuardSettings,
	at: Date,
): Promise<void> {
	const windowMinutes = settings.network_guard_window_minutes;
	const tripping: Pick<NetworkThrottle, Direction> = { up: null, down: null };
	for (const direction of free) {
		const thresholdMbit =
			direction === "up"
				? settings.network_guard_up_threshold_mbit
				: settings.network_guard_down_threshold_mbit;
		const rateMbit =
			direction === "up"
				? settings.network_throttle_up_mbit
				: settings.network_throttle_down_mbit;
		const average = await windowAverage(db, id, caps, direction, windowMinutes, at);
		if (average === null || !(average > thresholdMbit)) continue;
		tripping[direction] = {
			at: at.toISOString(),
			windowMinutes,
			averageMbit: round1(average),
			thresholdMbit,
			rateMbit,
		};
	}
	if (!tripping.up && !tripping.down) return;

	const written = await db.transaction().execute(async (trx) => {
		const current = await trx
			.selectFrom("workspaces")
			.select(["owner_user_id", "state", "network_throttle"])
			.where("id", "=", id)
			.forUpdate()
			.executeTakeFirst();
		if (current?.state !== "running") return false;
		// An unreadable row is replaced, as the guard treats it as no throttle.
		const before = NetworkThrottle.safeParse(current.network_throttle);
		const base: NetworkThrottle = before.success
			? before.data
			: { at: at.toISOString(), windowMinutes, up: null, down: null };
		// Only a direction still not slowed is added.
		const added = {
			up: base.up ? null : tripping.up,
			down: base.down ? null : tripping.down,
		};
		if (!added.up && !added.down) return false;
		const next: NetworkThrottle = {
			...base,
			up: base.up ?? added.up,
			down: base.down ?? added.down,
		};
		await trx
			.updateTable("workspaces")
			.set({ network_throttle: JSON.stringify(next) })
			.where("id", "=", id)
			.execute();
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.network_throttled",
			result: "ok",
			metadata: { windowMinutes, ...added },
		});
		await recordNotification(trx, current.owner_user_id, {
			tone: "warning",
			title: THROTTLED_TITLE,
			body: `It used the network heavily for ${windowMinutes} minutes, so it was slowed to ${slowedTo(added)}. It goes back to full speed after a quiet spell, or when it stops.`,
		});
		// No name: the text may reach the model when alerts are explained (SPEC.md section 20.4).
		await notifyAdministrators(trx, {
			tone: "warning",
			title: "A student's workspace was slowed for heavy network use",
			body: `It was slowed to ${slowedTo(added)}. The Workspaces tab shows whose it is, and its detail panel can lift the throttle.`,
		});
		return true;
	});
	if (written) {
		logger.info(
			{
				workspaceId: id,
				upMbit: tripping.up?.averageMbit,
				downMbit: tripping.down?.averageMbit,
			},
			"network throttled",
		);
	}
}

/** Below half the rate: a throttled workspace can always reach its rate, so the rate itself never lifts. */
function quiet(average: number, direction: NetworkThrottleDirection): boolean {
	return average < direction.rateMbit / 2;
}

/** Lift each slowed direction that has been quiet for the lift period since it tripped. */
async function judgeNetworkLift(
	db: Kysely<Database>,
	logger: Logger,
	id: string,
	caps: NetworkCaps,
	throttle: NetworkThrottle,
	settings: NetworkGuardSettings,
	at: Date,
): Promise<void> {
	const minutes = settings.network_guard_lift_minutes;
	const lifting: Direction[] = [];
	const averages: Partial<Record<Direction, number>> = {};
	for (const direction of DIRECTIONS) {
		const slowed = throttle[direction];
		if (!slowed) continue;
		const since = new Date(trippedAt(throttle, direction));
		const window = networkOverWindow(
			await loadSamples(db, id, since, minutes, at),
			at,
			minutes,
			caps,
		);
		if (!window) continue;
		const average = direction === "up" ? window.upMbit : window.downMbit;
		if (!quiet(average, slowed)) continue;
		lifting.push(direction);
		averages[direction] = round1(average);
	}
	if (lifting.length === 0) return;

	const lifted = await db.transaction().execute(async (trx) => {
		const current = await trx
			.selectFrom("workspaces")
			.select(["owner_user_id", "network_throttle"])
			.where("id", "=", id)
			.forUpdate()
			.executeTakeFirst();
		const parsed = NetworkThrottle.safeParse(current?.network_throttle);
		if (!current || !parsed.success) return false;
		const now = parsed.data;
		// Lift only what is still the throttle this tick judged.
		const still = lifting.filter(
			(d) => now[d] && trippedAt(now, d) === trippedAt(throttle, d),
		);
		if (still.length === 0) return false;
		const next: NetworkThrottle = { ...now };
		for (const d of still) next[d] = null;
		const cleared = !next.up && !next.down;
		await trx
			.updateTable("workspaces")
			.set({ network_throttle: cleared ? null : JSON.stringify(next) })
			.where("id", "=", id)
			.execute();
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.network_throttle_lifted",
			result: "ok",
			metadata: {
				reason: "idle",
				directions: still,
				...Object.fromEntries(still.map((d) => [`${d}Mbit`, averages[d]])),
			},
		});
		await recordNotification(trx, current.owner_user_id, {
			tone: "success",
			title: cleared ? THROTTLE_LIFTED_TITLE : PART_LIFTED_TITLE,
			body: `It was quiet long enough, so its ${still.map((d) => (d === "up" ? "upload" : "download")).join(" and ")} limit was lifted.`,
		});
		return true;
	});
	if (lifted)
		logger.info({ workspaceId: id, directions: lifting }, "network throttle lifted");
}
