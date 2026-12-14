/**
 * Stopping a whole process tree (SPEC.md §9.7, §18.1). Closing a terminal or
 * stopping a Check must also stop what its shell started in the background,
 * including `nohup` and `setsid` children that a hangup alone leaves running.
 * Monitor's checked tree actions build on {@link collectProcessTree} in
 * process-tree-checked.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	gone,
	parseStatLine,
	readStat,
	STOP_GRACE_MS,
	type StatLine,
	signalIfSame,
} from "./processes.js";

/** One process, identified by pid and start time so a reused pid is never hit. */
export interface TreeProcess {
	pid: number;
	startTime: string;
}

/** A parsed stat line with the pid it was read from. */
type ProcStat = StatLine & { pid: number };

function toTreeProcess({ pid, startTicks }: ProcStat): TreeProcess {
	return { pid, startTime: String(startTicks) };
}

/** The start time of a live process, to pin its identity against pid reuse. */
export async function readStartTime(pid: number): Promise<string | null> {
	const stat = await readStat("/proc", pid);
	return typeof stat === "object" ? String(stat.startTicks) : null;
}

function allProcesses(procRoot = "/proc"): ProcStat[] {
	// Synchronous on purpose: a workspace has few processes, and a thousand
	// small async reads queue behind the thread pool and take ten times longer.
	const found: ProcStat[] = [];
	for (const name of readdirSync(procRoot)) {
		if (!/^\d+$/.test(name)) continue;
		try {
			const stat = parseStatLine(readFileSync(join(procRoot, name, "stat"), "utf8"));
			if (stat) found.push({ pid: Number(name), ...stat });
		} catch {
			// The process ended while we looked.
		}
	}
	return found;
}

/**
 * The root, every descendant by parent pid, and, when the root leads its own
 * session, every process in that session. Never the agent itself.
 */
export async function collectProcessTree(
	rootPid: number,
	rootStartTime?: string,
	procRoot = "/proc",
): Promise<TreeProcess[]> {
	const processes = allProcesses(procRoot);
	const root = processes.find((entry) => entry.pid === rootPid);
	if (!root) return [];
	// A pid reused since the root started belongs to someone else.
	if (rootStartTime !== undefined && String(root.startTicks) !== rootStartTime)
		return [];
	const chosen = withDescendants(root, processes);
	// Only a session the root leads: otherwise the session could be the agent's.
	if (root.session === root.pid) {
		for (const entry of processes) {
			if (entry.session === root.pid) chosen.set(entry.pid, entry);
		}
	}
	chosen.delete(process.pid);
	return [...chosen.values()].map(toTreeProcess);
}

/** The root and every process below it by parent pid, keyed by pid. */
function withDescendants(
	root: ProcStat,
	processes: readonly ProcStat[],
): Map<number, ProcStat> {
	const children = new Map<number, ProcStat[]>();
	for (const entry of processes) {
		const list = children.get(entry.ppid) ?? [];
		list.push(entry);
		children.set(entry.ppid, list);
	}
	const chosen = new Map<number, ProcStat>([[root.pid, root]]);
	const queue = [root.pid];
	while (queue.length > 0) {
		const pid = queue.pop() as number;
		for (const child of children.get(pid) ?? []) {
			if (chosen.has(child.pid)) continue;
			chosen.set(child.pid, child);
			queue.push(child.pid);
		}
	}
	return chosen;
}

async function alive(target: TreeProcess): Promise<boolean> {
	return !(await gone("/proc", target.pid, Number(target.startTime)));
}

/**
 * Members of a session started during the grace period. A session id is never
 * handed out again while a member still holds it, so this cannot hit a stranger.
 */
function sessionMembers(session: number): TreeProcess[] {
	return allProcesses()
		.filter((entry) => entry.session === session && entry.pid !== process.pid)
		.map(toTreeProcess);
}

/**
 * Every process whose environment holds `entry` (`NAME=value`). A `setsid`
 * child leaves both the session and the parent chain, but keeps this.
 */
export function processesWithEnv(entry: string, procRoot = "/proc"): TreeProcess[] {
	const found: TreeProcess[] = [];
	for (const stat of allProcesses(procRoot)) {
		if (stat.pid === process.pid) continue;
		try {
			const environ = readFileSync(join(procRoot, String(stat.pid), "environ"), "utf8");
			if (environ.split("\0").includes(entry)) {
				found.push(toTreeProcess(stat));
			}
		} catch {
			// Ended meanwhile, or not ours to read.
		}
	}
	return found;
}

/** Signal a target only while its start time still matches, read just before the kill. */
async function signal(target: TreeProcess, name: NodeJS.Signals): Promise<void> {
	try {
		await signalIfSame(
			"/proc",
			target.pid,
			Number(target.startTime),
			name,
			(pid, sig) => process.kill(pid, sig),
		);
	} catch {
		// Already gone, or not ours to signal.
	}
}

const POLL_MS = 100;

/**
 * SIGTERM every process, then SIGKILL whatever is left after the grace period,
 * plus anything that joined the root's session meanwhile.
 */
export async function stopProcesses(
	targets: readonly TreeProcess[],
	graceMs: number = STOP_GRACE_MS,
	rootPid?: number,
): Promise<void> {
	for (const target of targets) await signal(target, "SIGTERM");
	const left = await survivors(targets, graceMs);
	if (rootPid !== undefined && targets.length > 0) {
		const known = new Set(left.map((target) => target.pid));
		for (const member of sessionMembers(rootPid)) {
			if (!known.has(member.pid)) left.push(member);
		}
	}
	for (const target of left) await signal(target, "SIGKILL");
}

/** Poll until every target has exited or `graceMs` passes; returns those still alive. */
async function survivors(
	targets: readonly TreeProcess[],
	graceMs: number,
): Promise<TreeProcess[]> {
	const deadline = Date.now() + graceMs;
	let left = [...targets];
	while (left.length > 0 && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		const still: TreeProcess[] = [];
		for (const target of left) if (await alive(target)) still.push(target);
		left = still;
	}
	return left;
}

/** Stop a process and everything it started (SPEC.md §9.7, §18.1). */
export async function killProcessTree(
	rootPid: number,
	rootStartTime?: string,
	graceMs: number = STOP_GRACE_MS,
): Promise<void> {
	await stopProcesses(
		await collectProcessTree(rootPid, rootStartTime),
		graceMs,
		rootPid,
	);
}
