// An administrator's stop or kill of one workspace process, sent through Incus exec and judged from the host (ADR 0087).
import { setTimeout as sleep } from "node:timers/promises";
import type {
	InstanceSignalRequest,
	InstanceSignalResponse,
	ProcessStopSignal,
} from "@portikus/contracts";
import { errorMessage } from "@portikus/observability";
import { instanceOnHost } from "./instance-usage.js";
import { findInstanceProcess, hostProcessEnded } from "./processes.js";
import type { ProviderHost } from "./provider-host.js";
import { STUDENT_UID } from "./start-setup.js";

/** procps's kill, the only one in the Debian workspace image. */
export const KILL_PATH = "/usr/bin/kill";

/** How long the exec may take before Incus is no longer waited for. */
const EXEC_TIMEOUT_SECONDS = 5;

/** How long the host is watched for the process to end, per signal. */
const OBSERVE_MS: Record<ProcessStopSignal, number> = {
	SIGTERM: 5000,
	SIGKILL: 1000,
};

/** How often the host's /proc is read while watching. */
const POLL_MS = 100;

const KILL_NAME: Record<ProcessStopSignal, string> = {
	SIGTERM: "TERM",
	SIGKILL: "KILL",
};

/**
 * Stop or kill one process of a running instance (ADR 0087). The process is
 * found, checked against its start ticks and judged protected from the
 * host's /proc and cgroup tree. The signal is sent by `kill` run through
 * Incus exec as the student, so it reaches only the student's own
 * processes. The exec runs in a container the student controls, so its exit
 * status and output are ignored: only the host's /proc decides whether the
 * process ended.
 */
export async function signalInstanceProcess(
	host: ProviderHost,
	name: string,
	pid: number,
	req: InstanceSignalRequest,
	signal?: AbortSignal,
	options: { pollMs?: number } = {},
): Promise<InstanceSignalResponse> {
	const where = await instanceOnHost(host, name, signal);
	const found = await findInstanceProcess(where, pid, signal);
	if (!found) return { outcome: "not_found" };
	if (found.process.startTicks !== req.startTicks) return { outcome: "changed" };
	if (found.protected) return { outcome: "protected" };

	let sent = true;
	try {
		await host.client.exec(
			name,
			[KILL_PATH, "-s", KILL_NAME[req.signal], "--", String(pid)],
			{ timeoutSeconds: EXEC_TIMEOUT_SECONDS, user: STUDENT_UID },
			signal,
		);
	} catch (err) {
		signal?.throwIfAborted();
		sent = false;
		host.log.warn(
			{ instance: name, err: errorMessage(err) },
			"process signal exec failed",
		);
	}

	const { hostPid, startTicks } = found.process;
	const pollMs = options.pollMs ?? POLL_MS;
	const deadline = Date.now() + OBSERVE_MS[req.signal];
	for (;;) {
		if (await hostProcessEnded(where.procRoot, hostPid, startTicks)) {
			return { outcome: "exited" };
		}
		if (Date.now() >= deadline) break;
		try {
			await sleep(pollMs, undefined, { signal });
		} catch (err) {
			if (!signal?.aborted) throw err;
			// The caller's budget ran out while the signal was already sent:
			// answer with what the host shows now, so the stop is still recorded.
			if (await hostProcessEnded(where.procRoot, hostPid, startTicks)) {
				return { outcome: "exited" };
			}
			break;
		}
	}
	return { outcome: sent ? "running" : "failed" };
}
