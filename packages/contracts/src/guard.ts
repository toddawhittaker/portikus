import type { EffectiveGuard, GuardConfig, WorkspaceLimits } from "./admin.js";
import type { NetworkThrottle } from "./workspace.js";

/** The platform guard values as the `settings` row holds them (ADR 0032). */
export interface GuardPlatform {
	cpu_guard_threshold_percent: number;
	memory_guard_threshold_percent: number;
	guard_window_minutes: number;
	cpu_throttle_share_percent: number;
	idle_stop_minutes: number;
}

/** The settings columns a `GuardPlatform` is read from. */
export const GUARD_PLATFORM_COLUMNS = [
	"cpu_guard_threshold_percent",
	"memory_guard_threshold_percent",
	"guard_window_minutes",
	"cpu_throttle_share_percent",
	"idle_stop_minutes",
] as const satisfies readonly (keyof GuardPlatform)[];

/** The values one workspace runs with: any override key wins over the platform value. */
export function effectiveGuard(
	platform: GuardPlatform,
	overrides: GuardConfig | null,
): EffectiveGuard {
	return {
		cpuThresholdPercent:
			overrides?.cpuThresholdPercent ?? platform.cpu_guard_threshold_percent,
		memoryThresholdPercent:
			overrides?.memoryThresholdPercent ?? platform.memory_guard_threshold_percent,
		windowMinutes: overrides?.windowMinutes ?? platform.guard_window_minutes,
		throttleSharePercent:
			overrides?.throttleSharePercent ?? platform.cpu_throttle_share_percent,
		idleStopMinutes: overrides?.idleStopMinutes ?? platform.idle_stop_minutes,
	};
}

/** The idle-lift values as the `settings` row holds them. */
export interface IdleLiftPlatform {
	cpu_idle_lift_minutes: number;
	cpu_idle_lift_percent: number;
}

/** When a throttle lifts on its own, or null when lifting is off (percent 0). */
export function idleLift(
	platform: IdleLiftPlatform,
): { minutes: number; percent: number } | null {
	if (platform.cpu_idle_lift_percent === 0) return null;
	return {
		minutes: platform.cpu_idle_lift_minutes,
		percent: platform.cpu_idle_lift_percent,
	};
}

/** The throttle-hold values as the `settings` row holds them (SPEC.md §19.4). */
export interface ThrottleHoldPlatform {
	cpu_throttle_hold_after: number;
	cpu_throttle_hold_hours: number;
}

/**
 * Record a throttle at `at`: the recent throttle times trimmed to the hold
 * window with `at` added, and why it is held when it is the Nth within the
 * window, or null when it is not or holding is off (after 0).
 */
export function throttleHold(
	platform: ThrottleHoldPlatform,
	recent: Date[],
	at: Date,
): { recent: Date[]; held: { count: number; hours: number } | null } {
	const hours = platform.cpu_throttle_hold_hours;
	const since = at.getTime() - hours * 3_600_000;
	const kept = [...recent.filter((t) => t.getTime() > since), at];
	const after = platform.cpu_throttle_hold_after;
	const held = after > 0 && kept.length >= after ? { count: kept.length, hours } : null;
	return { recent: kept, held };
}

/** The time slice for `share` percent of `cpuLimit` CPUs, never a percentage (ADR 0032). */
export function allowanceFor(sharePercent: number, cpuLimit: number): string {
	const ms = Math.max(1, Math.round((sharePercent / 100) * cpuLimit * 100));
	return `${ms}ms/100ms`;
}

/** Whether a time slice gives less than `cpuLimit` whole CPUs, so it slows anything. */
export function isThrottling(allowance: string, cpuLimit: number): boolean {
	return Number.parseInt(allowance, 10) < cpuLimit * 100;
}

/**
 * The number of CPUs an Incus `limits.cpu` value gives: a count such as "4"
 * or a CPU set such as "0-3" or "0,2,5-6". Null when unset or unreadable.
 */
export function countIncusCpus(value: unknown): number | null {
	if (typeof value !== "string" || value.trim() === "") return null;
	const text = value.trim();
	if (/^\d+$/.test(text)) {
		const n = Number(text);
		return n > 0 ? n : null;
	}
	let count = 0;
	for (const part of text.split(",")) {
		const range = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
		if (!range) return null;
		const first = Number(range[1]);
		const last = range[2] === undefined ? first : Number(range[2]);
		if (last < first) return null;
		count += last - first + 1;
	}
	return count;
}

/** The cap on one workspace's "keep running until" hold: its override wins. */
export function keepRunningMaxHours(
	platformHours: number,
	overrides: GuardConfig | null,
): number {
	return overrides?.keepRunningMaxHours ?? platformHours;
}

/** The hold cap when no settings row exists yet; the column default. */
export const DEFAULT_KEEP_RUNNING_MAX_HOURS = 12;

/** How far past the cap a requested hold may land and still be clamped to it (browser clock skew). */
export const KEEP_RUNNING_SKEW_MS = 5 * 60_000;

/**
 * Why a "keep running until" time is refused, or null when it is allowed
 *: it must be ahead of now and at most `maxHours` from now, give or
 * take KEEP_RUNNING_SKEW_MS, which the caller clamps away. A cap of 0 refuses
 * every hold.
 */
export function keepRunningRefusal(
	until: Date,
	now: Date,
	maxHours: number,
): "off" | "past" | "too-far" | null {
	if (maxHours === 0) return "off";
	if (until.getTime() <= now.getTime()) return "past";
	if (until.getTime() > now.getTime() + maxHours * 3_600_000 + KEEP_RUNNING_SKEW_MS) {
		return "too-far";
	}
	return null;
}

/** How often the worker's guard samples every running workspace (ADR 0032). */
export const GUARD_SAMPLE_SECONDS = 60;

/** The longest guard window an administrator may set (ADR 0032). */
export const MAX_GUARD_WINDOW_MINUTES = 240;

/**
 * Usage samples older than the longest window plus five minutes are pruned.
 * The heat map never reaches further back.
 */
export const SAMPLE_RETENTION_MINUTES = MAX_GUARD_WINDOW_MINUTES + 5;

/**
 * Whether the instance booted between two consecutive samples: the boot
 * marker changed, or the CPU counter dropped. A counter cannot drop within
 * one boot, and a restarted init can reuse the old marker (ADR 0032).
 */
export function restartedBetween(
	prev: { bootMarker: string | null; cpuUsageNs: bigint },
	cur: { bootMarker: string | null; cpuUsageNs: bigint },
): boolean {
	const bothMarkers = prev.bootMarker !== null && cur.bootMarker !== null;
	return (
		(bothMarkers && prev.bootMarker !== cur.bootMarker) ||
		cur.cpuUsageNs < prev.cpuUsageNs
	);
}

/** The site's workspace limits as the `settings` row holds them (SPEC.md section 19.4). */
export interface SiteLimits {
	workspace_cpu: number;
	workspace_memory_mib: number;
	workspace_processes: number;
	workspace_network_up_mbit: number;
	workspace_network_down_mbit: number;
}

/** The settings columns a `SiteLimits` is read from. */
export const SITE_LIMIT_COLUMNS = [
	"workspace_cpu",
	"workspace_memory_mib",
	"workspace_processes",
	"workspace_network_up_mbit",
	"workspace_network_down_mbit",
] as const satisfies readonly (keyof SiteLimits)[];

/** Every limit an instance carries, as the worker sets and records it. */
export type InstanceLimits = Required<WorkspaceLimits>;

/**
 * What one workspace's instance must have (SPEC.md section 19.4, ADR 0089):
 * each override, else the site's value; a direction the network guard
 * throttled gets the lower of that and the throttle's rate.
 */
export function instanceLimits(
	limitsConfig: WorkspaceLimits | null,
	site: SiteLimits,
	networkThrottle: NetworkThrottle | null,
): InstanceLimits {
	const up = limitsConfig?.networkUpMbit ?? site.workspace_network_up_mbit;
	const down = limitsConfig?.networkDownMbit ?? site.workspace_network_down_mbit;
	const upRate = networkThrottle?.up?.rateMbit;
	const downRate = networkThrottle?.down?.rateMbit;
	return {
		cpu: limitsConfig?.cpu ?? site.workspace_cpu,
		memoryMiB: limitsConfig?.memoryMiB ?? site.workspace_memory_mib,
		processes: limitsConfig?.processes ?? site.workspace_processes,
		networkUpMbit: upRate === undefined ? up : Math.min(up, upRate),
		networkDownMbit: downRate === undefined ? down : Math.min(down, downRate),
	};
}

/** Whether the limits an instance was last given match the ones it must have. */
export function sameInstanceLimits(
	applied: WorkspaceLimits | null,
	wanted: InstanceLimits,
): boolean {
	return (
		applied !== null &&
		applied.cpu === wanted.cpu &&
		applied.memoryMiB === wanted.memoryMiB &&
		applied.processes === wanted.processes &&
		applied.networkUpMbit === wanted.networkUpMbit &&
		applied.networkDownMbit === wanted.networkDownMbit
	);
}
