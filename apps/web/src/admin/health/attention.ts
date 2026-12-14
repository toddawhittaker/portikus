import {
	type HealthReport,
	POOL_WARN_PERCENT,
	poolFillPercent,
} from "@portikus/contracts";
import { WARN_AT } from "../../monitor/format.js";
import { directionWindow, throttledSince } from "../../monitor/networkThrottle.js";
import { mbitText } from "../users/usageText.js";

export function usedPercent(used: number, total: number): number {
	return total > 0 ? Math.round((used / total) * 100) : 0;
}

/** The memory warning, at the share where the meters turn amber. */
export const MEMORY_WARNING = `Memory is over ${Math.round(WARN_AT * 100)}% full`;

export function isNearlyFull(used: number, total: number): boolean {
	return total > 0 && used / total >= WARN_AT;
}

/** Names metadata when it, not data, is the figure over the line. */
export function poolWarning(pool: {
	usedBytes: number;
	totalBytes: number;
	metadataPercent: number | null;
}): string | null {
	if (poolFillPercent(pool) < POOL_WARN_PERCENT) return null;
	const data = pool.totalBytes > 0 ? (pool.usedBytes / pool.totalBytes) * 100 : 0;
	return (pool.metadataPercent ?? 0) > data
		? `Storage pool metadata is over ${POOL_WARN_PERCENT}% full`
		: `Storage pool is over ${POOL_WARN_PERCENT}% full`;
}

/** A problem the report marks, and where to look into it. */
export interface HealthProblem {
	text: string;
	action: string;
	tab: "logs" | "users";
	search: Record<string, string>;
}

/**
 * The problems an administrator should act on, most pressing first, besides
 * guarded workspaces (SPEC.md section 25.6).
 */
export function healthProblems(report: HealthReport): HealthProblem[] {
	const problems: HealthProblem[] = [];
	const logs = (text: string): HealthProblem => ({
		text,
		action: "Open Logs",
		tab: "logs",
		search: { level: "error,warn", since: "24h" },
	});
	// No sample means the controller's state is unknown, not down, so the worker
	// is the thing to look into.
	if (report.controller === null) {
		problems.push({
			text: "Worker not reporting",
			action: "Open Logs",
			tab: "logs",
			search: { service: "worker", since: "24h" },
		});
	} else if (!report.controller.reachable) {
		problems.push(logs("Controller not reachable"));
	}
	if (report.agents.answering < report.agents.running) {
		const silent = report.agents.running - report.agents.answering;
		problems.push({
			text: `${silent} workspace agent${silent === 1 ? "" : "s"} not answering`,
			action: "Open Users",
			tab: "users",
			search: {},
		});
	}
	const failures = Object.values(report.last24h).reduce((sum, n) => sum + n, 0);
	if (failures > 0) {
		problems.push(
			logs(`${failures} failure${failures === 1 ? "" : "s"} in the last 24 hours`),
		);
	}
	const { host } = report;
	if (host && isNearlyFull(host.memory.usedBytes, host.memory.totalBytes)) {
		problems.push({
			text: MEMORY_WARNING,
			action: "Open Users",
			tab: "users",
			search: {},
		});
	}
	const pool = host ? poolWarning(host.pool) : null;
	if (pool)
		problems.push({ text: pool, action: "Open Users", tab: "users", search: {} });
	return problems;
}

/**
 * "Network upload 7.2, download 0.4 Mbit/s over 15 minutes": the averages that
 * tripped, each direction slowed. Directions judged over different windows say
 * each its own: "Network upload 7.2 Mbit/s over 15 minutes, download 0.4 Mbit/s over 5 minutes".
 */
function networkAverage(
	throttle: NonNullable<HealthReport["guard"][number]["networkThrottle"]>,
) {
	const directions = [
		throttle.up ? { name: "upload", direction: throttle.up } : null,
		throttle.down ? { name: "download", direction: throttle.down } : null,
	].filter((item) => item !== null);
	const windows = directions.map((item) => directionWindow(throttle, item.direction));
	if (new Set(windows).size > 1) {
		const parts = directions.map(
			(item, index) =>
				`${item.name} ${mbitText(item.direction.averageMbit)} Mbit/s over ${windows[index]} minutes`,
		);
		return `Network ${parts.join(", ")}`;
	}
	const text = directions
		.map((item) => `${item.name} ${mbitText(item.direction.averageMbit)}`)
		.join(", ");
	return `Network ${text} Mbit/s over ${windows[0] ?? throttle.windowMinutes} minutes`;
}

/** One row per throttle, network slowdown or memory flag, a workspace with several getting one each. */
export function guardRows(guard: HealthReport["guard"]) {
	return guard.flatMap((entry) => [
		...(entry.cpuThrottle
			? [
					{
						key: `${entry.workspaceId}-cpu`,
						workspaceId: entry.workspaceId,
						owner: entry.owner,
						which: "Throttled",
						held: entry.cpuThrottle.held !== undefined,
						at: entry.cpuThrottle.at,
						average: `CPU ${Math.round(entry.cpuThrottle.averagePercent)}% over ${entry.cpuThrottle.windowMinutes} minutes`,
					},
				]
			: []),
		...(entry.networkThrottle
			? [
					{
						key: `${entry.workspaceId}-network`,
						workspaceId: entry.workspaceId,
						owner: entry.owner,
						which: "Slowed (network)",
						held: false,
						at: throttledSince(entry.networkThrottle),
						average: networkAverage(entry.networkThrottle),
					},
				]
			: []),
		...(entry.memoryFlag
			? [
					{
						key: `${entry.workspaceId}-memory`,
						workspaceId: entry.workspaceId,
						owner: entry.owner,
						which: "High memory",
						held: false,
						at: entry.memoryFlag.at,
						average: `Memory ${Math.round(entry.memoryFlag.averagePercent)}% over ${entry.memoryFlag.windowMinutes} minutes`,
					},
				]
			: []),
	]);
}

type GuardRow = ReturnType<typeof guardRows>[number];

/** Everything on the Health tab's Needs attention list, and how many rows that is. */
export interface Attention {
	guard: GuardRow[];
	problems: HealthProblem[];
	count: number;
}

/**
 * The one list the Health rail mark, the status bar and the Needs attention
 * list all read, so their counts cannot disagree (SPEC.md section 25.6).
 */
export function attentionOf(report: HealthReport): Attention {
	const guard = guardRows(report.guard);
	const problems = healthProblems(report);
	return { guard, problems, count: guard.length + problems.length };
}
