// A workspace's CPU limit and the Incus keys that carry it (SPEC.md section 19.4, ADR 0032).
import { allowanceFor, countIncusCpus } from "@portikus/contracts";

/** The CPU limit, N CPUs' worth of time; `limits.cpu` holds the visible count instead. */
export const CPU_LIMIT_KEY = "user.portikus.cpu_limit";

/** The time slice: the full one for N, or a shorter one from the resource guard. */
export const CPU_ALLOWANCE_KEY = "limits.cpu.allowance";

/** An instance's CPU limit, from its own config first and then its expanded one. */
export function instanceCpuLimit(
	own: Record<string, string>,
	expanded: Record<string, string>,
	hostCpuCount: number,
): number {
	return (
		countIncusCpus(own[CPU_LIMIT_KEY]) ??
		// An own `limits.cpu` with no user key is a count of N, not of visible CPUs.
		countIncusCpus(own["limits.cpu"]) ??
		countIncusCpus(expanded[CPU_LIMIT_KEY]) ??
		countIncusCpus(expanded["limits.cpu"]) ??
		hostCpuCount
	);
}

/** Whether the instance sets its CPU limit itself rather than taking the profile's. */
export function hasOwnCpuLimit(own: Record<string, string>): boolean {
	return own[CPU_LIMIT_KEY] !== undefined || own["limits.cpu"] !== undefined;
}

/** The unthrottled keys for a limit of `limit` CPUs: it sees twice as many, up to the host's. */
export function cpuLimitKeys(
	limit: number,
	hostCpuCount: number,
): Record<string, string> {
	return {
		[CPU_LIMIT_KEY]: String(limit),
		"limits.cpu": String(Math.min(2 * limit, hostCpuCount)),
		[CPU_ALLOWANCE_KEY]: allowanceFor(100, limit),
	};
}
