import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import { loadNewestHost } from "./workspace-summary.js";

/** What the host can give one workspace: its CPU count and memory in MiB. */
export interface HostCapacity {
	cpuCount: number;
	memoryMiB: number;
}

/** The host's CPUs and memory from the newest health sample, or null without one. */
export async function loadHostCapacity(
	db: Kysely<Database>,
): Promise<HostCapacity | null> {
	const host = await loadNewestHost(db);
	if (!host) return null;
	return {
		cpuCount: host.cpuCount,
		memoryMiB: Math.floor(host.memory.totalBytes / 2 ** 20),
	};
}

/** A refusal with its HTTP status and error code. */
export interface Refusal {
	status: 400 | 409;
	code: "VALIDATION_FAILED" | "HOST_CAPACITY_UNKNOWN";
	message: string;
}

const HOST_CAPACITY_UNKNOWN_MESSAGE =
	"The host has not reported its CPUs and memory yet, so this limit cannot be checked. Try again in a minute.";

/**
 * Why a CPU or memory limit cannot be set, or null: more than the host has
 * would make every limits sync fail, as Incus refuses the whole request. A
 * site value that changes is refused while the host is unknown (fail closed);
 * a workspace's own value is checked only when the host is known.
 */
export function capacityRefusal(
	wanted: { cpu?: number | null; memoryMiB?: number | null },
	host: HostCapacity | null,
	failClosed: boolean,
): Refusal | null {
	const asks = (wanted.cpu ?? null) !== null || (wanted.memoryMiB ?? null) !== null;
	if (!asks) return null;
	if (!host) {
		return failClosed
			? {
					status: 409,
					code: "HOST_CAPACITY_UNKNOWN",
					message: HOST_CAPACITY_UNKNOWN_MESSAGE,
				}
			: null;
	}
	if (wanted.cpu != null && wanted.cpu > host.cpuCount) {
		return {
			status: 400,
			code: "VALIDATION_FAILED",
			message: `This host has only ${host.cpuCount} CPUs.`,
		};
	}
	if (wanted.memoryMiB != null && wanted.memoryMiB > host.memoryMiB) {
		return {
			status: 400,
			code: "VALIDATION_FAILED",
			message: `This host has only ${host.memoryMiB} MiB of memory.`,
		};
	}
	return null;
}
