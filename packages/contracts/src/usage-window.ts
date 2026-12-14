import { z } from "zod";
import { GUARD_SAMPLE_SECONDS, restartedBetween } from "./guard.js";

const bytes = z.number().int().nonnegative();

/** One workspace's mapped bytes in the thin pool, per volume (SPEC.md section 20.1). */
export const VolumeUse = z.object({
	rootBytes: bytes,
	homeBytes: bytes,
	dockerBytes: bytes,
	recoveryBytes: bytes,
});
export type VolumeUse = z.infer<typeof VolumeUse>;

/** One guard sample of a workspace, as the usage maths reads it (ADR 0032, ADR 0089). */
export interface UsageSample {
	observedAt: Date;
	bootMarker: string | null;
	cpuUsageNs: bigint;
	cpuLimit: number;
	/** eth0 bytes received and sent since boot; null in samples taken before they were kept. */
	rxBytes: bigint | null;
	txBytes: bigint | null;
}

/** A workspace's use over one window of its latest run (SPEC.md section 20.1). */
export const UsageWindow = z.object({
	/** How many seconds the figures cover. */
	seconds: z.number().positive(),
	/** True when the run began inside the window, so the figures cover less of it. */
	short: z.boolean(),
	/** CPU time used as a percent of the CPU limit, 0 to 100. */
	cpuPercent: z.number().min(0).max(100),
	/** Average Mbit/s; null when a sample at either end has no byte counters. */
	downMbit: z.number().nullable(),
	upMbit: z.number().nullable(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;

/** The windows the Users list can show, in minutes (SPEC.md section 20.1). */
export const USAGE_WINDOW_MINUTES = ["1", "5", "15"] as const;
export type UsageWindowMinutes = (typeof USAGE_WINDOW_MINUTES)[number];

/** The longest gap between two samples of one run; a longer one is where a stop left none. */
const RUN_GAP_MS = 2 * GUARD_SAMPLE_SECONDS * 1000;

function counterDropped(prev: bigint | null, cur: bigint | null): boolean {
	return prev !== null && cur !== null && cur < prev;
}

/**
 * Whether the instance restarted between two consecutive samples: a new boot
 * or the CPU counter going down (restartedBetween), or a byte counter going
 * down, as they reset at boot. A gap with no samples is not a restart here:
 * the counters run on across it. The guard and the Health tab use this rule.
 */
export function newRunBetween(
	prev: Pick<UsageSample, "bootMarker" | "cpuUsageNs" | "rxBytes" | "txBytes">,
	cur: Pick<UsageSample, "bootMarker" | "cpuUsageNs" | "rxBytes" | "txBytes">,
): boolean {
	return (
		restartedBetween(prev, cur) ||
		counterDropped(prev.rxBytes, cur.rxBytes) ||
		counterDropped(prev.txBytes, cur.txBytes)
	);
}

/**
 * The samples since the latest restart, from samples in ascending time: a
 * restart is what restartedBetween says, a byte counter going down (they
 * reset at boot), or a gap of more than two sample intervals.
 */
export function latestRun<T extends UsageSample>(samples: readonly T[]): T[] {
	let runStart = 0;
	for (let i = 1; i < samples.length; i++) {
		const prev = samples[i - 1];
		const cur = samples[i];
		const gap =
			prev && cur && cur.observedAt.getTime() - prev.observedAt.getTime() > RUN_GAP_MS;
		if (prev && cur && (newRunBetween(prev, cur) || gap)) runStart = i;
	}
	return samples.slice(runStart);
}

function mbitBetween(
	from: bigint | null,
	to: bigint | null,
	seconds: number,
): number | null {
	if (from === null || to === null) return null;
	return (Number(to - from) * 8) / seconds / 1e6;
}

/**
 * A workspace's CPU and network use over the `minutes` before `at`, from its
 * samples in ascending time. Only the latest run counts. The window ends at
 * the newest sample, not at `at`, since samples come a little over a minute
 * apart, and starts at the newest sample at or before `minutes` earlier than
 * that; when the run began later,
 * it starts at the run's first sample and is marked short. Null with fewer
 * than two samples in the run, or when the newest is more than two sample
 * intervals before `at`, which means the workspace stopped.
 */
export function usageOverWindow(
	samples: readonly UsageSample[],
	at: Date,
	minutes: number,
): UsageWindow | null {
	const run = latestRun(samples.filter((s) => s.observedAt <= at));
	const last = run.at(-1);
	if (run.length < 2 || !last) return null;
	if (at.getTime() - last.observedAt.getTime() > RUN_GAP_MS) return null;

	const windowStart = last.observedAt.getTime() - minutes * 60_000;
	let anchor: UsageSample | undefined;
	for (const s of run) if (s.observedAt.getTime() <= windowStart) anchor = s;
	const short = anchor === undefined;
	anchor ??= run[0];
	if (!anchor || anchor === last) return null;

	const seconds = (last.observedAt.getTime() - anchor.observedAt.getTime()) / 1000;
	const cpuNs = Number(last.cpuUsageNs - anchor.cpuUsageNs);
	const cpuPercent = (cpuNs / (seconds * 1e9 * last.cpuLimit)) * 100;
	return {
		seconds,
		short,
		cpuPercent: Math.min(100, Math.max(0, cpuPercent)),
		downMbit: mbitBetween(anchor.rxBytes, last.rxBytes, seconds),
		upMbit: mbitBetween(anchor.txBytes, last.txBytes, seconds),
	};
}
