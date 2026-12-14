/**
 * Reading and stopping one of the student's processes (SPEC.md §18.3). The
 * agent runs as the student, so the kernel already refuses anyone else's
 * process; the protected set keeps PID 1, the agent, its attach clients,
 * the tmux server and its pane shells from being signalled by accident.
 * Command lines are returned to the student only and never logged.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PROCESS_COMMAND_LINE_LIMIT } from "@portikus/contracts";
import { AgentFailure } from "./errors.js";
import { readText } from "./fs-helpers.js";

/** How long a stopped process has to exit before the answer is "still running". */
export const STOP_GRACE_MS = 3000;

const POLL_MS = 100;

/** What `/proc/<pid>/stat` and `status` say about one process. */
export interface ProcessFacts {
	pid: number;
	/** Short name, between the first `(` and the last `)` of the stat line. */
	name: string;
	/** Single-letter state; `Z` is a zombie. */
	state: string;
	startTicks: number;
	utime: number;
	stime: number;
	/** Real and effective uid from `status`. */
	uids: [number, number];
}

/** Who may not be signalled, and whose command lines may be read. */
export interface ProcessOwner {
	/** The agent's own PID. */
	selfPid: number;
	/** The student's uid, which the agent runs as. */
	studentUid: number;
	/**
	 * The agent's attach clients, the tmux server and its pane shells, from
	 * {@link protectedTree}. By PID, not by name: any process can call itself
	 * "tmux: server".
	 */
	protectedPids: ReadonlySet<number>;
}

/** The fields of a stat line that a stop and a usage sample need. */
export interface StatLine {
	name: string;
	state: string;
	ppid: number;
	/** The session id, field 6. */
	session: number;
	startTicks: number;
	utime: number;
	stime: number;
	/** The nice value, -20 (most favoured) to 19 (least). */
	nice: number;
}

/** Parse a stat line. The name may hold spaces and parentheses. */
export function parseStatLine(text: string): StatLine | null {
	const open = text.indexOf("(");
	const close = text.lastIndexOf(")");
	if (open < 0 || close < open) return null;
	const fields = text
		.slice(close + 1)
		.trim()
		.split(/\s+/);
	// Indexes after the name: state (field 3) is 0, ppid (4) is 1, session (6)
	// is 3, utime (14) and stime (15) are 11 and 12, nice (19) is 16, and
	// starttime (22) is 19.
	const state = fields[0];
	const ppid = Number(fields[1]);
	const session = Number(fields[3]);
	const utime = Number(fields[11]);
	const stime = Number(fields[12]);
	const nice = Number(fields[16]);
	const startTicks = Number(fields[19]);
	if (!state || !Number.isSafeInteger(startTicks) || startTicks < 0) return null;
	if (!Number.isSafeInteger(ppid) || ppid < 0) return null;
	if (!Number.isSafeInteger(session) || session < 0) return null;
	if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
	if (!Number.isInteger(nice)) return null;
	return {
		name: text.slice(open + 1, close),
		state,
		ppid,
		session,
		startTicks,
		utime,
		stime,
		nice,
	};
}

/** Real and effective uid from a `status` file. */
export function parseStatusUids(text: string): [number, number] | null {
	const line = text.split("\n").find((one) => one.startsWith("Uid:"));
	if (!line) return null;
	const [real, effective] = line.slice(4).trim().split(/\s+/).map(Number);
	if (!Number.isSafeInteger(real) || !Number.isSafeInteger(effective)) return null;
	return [real as number, effective as number];
}

/**
 * A stat file read: the parsed line, "missing" when the process does not
 * exist (ENOENT, or ESRCH when it exits mid-read), or "unreadable" for any
 * other failure, which says nothing about whether the process is running.
 */
export type StatRead = StatLine | "missing" | "unreadable";

/** Read and parse `<procRoot>/<pid>/stat`. */
export async function readStat(procRoot: string, pid: number): Promise<StatRead> {
	try {
		const stat = parseStatLine(
			await readFile(join(procRoot, String(pid), "stat"), "utf8"),
		);
		return stat ?? "unreadable";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ESRCH" ? "missing" : "unreadable";
	}
}

/** Read one process, or null when it is gone or unreadable. */
export async function readProcess(
	procRoot: string,
	pid: number,
): Promise<ProcessFacts | null> {
	const [stat, statusText] = await Promise.all([
		readStat(procRoot, pid),
		readText(join(procRoot, String(pid), "status")),
	]);
	if (typeof stat === "string" || statusText === null) return null;
	const uids = parseStatusUids(statusText);
	if (!uids) return null;
	return { pid, ...stat, uids };
}

/** Whether the student owns the process: both its real and effective uid are theirs. */
export function ownedByStudent(
	facts: Pick<ProcessFacts, "uids">,
	owner: Pick<ProcessOwner, "studentUid">,
): boolean {
	return facts.uids[0] === owner.studentUid && facts.uids[1] === owner.studentUid;
}

/** A process no stop path may signal (SPEC.md §18.3). */
export function isProtected(facts: ProcessFacts, owner: ProcessOwner): boolean {
	return (
		facts.pid === 1 ||
		facts.pid === owner.selfPid ||
		!ownedByStudent(facts, owner) ||
		owner.protectedPids.has(facts.pid)
	);
}

/** A `cmdline` file as one line: NULs become spaces, capped for the wire. */
export function formatCommandLine(raw: string): string | null {
	const line = raw.replace(/\0+$/, "").replaceAll("\0", " ");
	if (line === "") return null;
	return line.slice(0, PROCESS_COMMAND_LINE_LIMIT);
}

/** The command line of one of the student's own processes, or null. */
export async function readCommandLine(
	procRoot: string,
	pid: number,
): Promise<string | null> {
	const raw = await readText(join(procRoot, String(pid), "cmdline"));
	return raw === null ? null : formatCommandLine(raw);
}

/**
 * The PIDs no stop may signal besides PID 1 (SPEC.md §18.3): the agent, its
 * terminals' attach clients, and the tmux server with its direct children,
 * the pane shells. Only the platform's own machinery: a program the agent
 * starts for the student, such as a check run, stays stoppable, and so does
 * anything a pane shell runs. Read from `/proc` parent links each call.
 */
export async function protectedTree(
	procRoot: string,
	selfPid: number,
	tmuxPid: number | null,
	attachPids: Iterable<number>,
): Promise<Set<number>> {
	const tree = new Set<number>([selfPid, ...attachPids]);
	if (tmuxPid === null) return tree;
	tree.add(tmuxPid);
	let names: string[];
	try {
		names = await readdir(procRoot);
	} catch {
		names = [];
	}
	await Promise.all(
		names.map(async (name) => {
			if (!/^[1-9]\d*$/.test(name)) return;
			const stat = await readStat(procRoot, Number(name));
			if (typeof stat === "object" && stat.ppid === tmuxPid) tree.add(Number(name));
		}),
	);
	return tree;
}

/** How long a "no tmux server" answer is reused before tmux is asked again. */
const NO_SERVER_REUSE_MS = 10_000;

/**
 * Remembers the tmux server's PID while that process lives, so a usage
 * sample each second does not start a tmux client each second. `lookup`
 * asks tmux itself; a PID left over from a dead server is asked again.
 * A "no server" answer is reused for ten seconds unless `fresh` is set,
 * which a stop does so a just-started server is never missed.
 */
export function tmuxPidSource(
	procRoot: string,
	lookup: () => Promise<number | null>,
	now: () => number = Date.now,
): (fresh?: boolean) => Promise<number | null> {
	let known: { pid: number; startTicks: number } | null = null;
	let noServerAt: number | null = null;
	return async (fresh = false) => {
		if (known) {
			const facts = await readProcess(procRoot, known.pid);
			if (facts && facts.startTicks === known.startTicks) return known.pid;
			known = null;
		}
		if (!fresh && noServerAt !== null && now() - noServerAt < NO_SERVER_REUSE_MS) {
			return null;
		}
		noServerAt = null;
		const pid = await lookup();
		if (pid === null) {
			noServerAt = now();
			return null;
		}
		const facts = await readProcess(procRoot, pid);
		if (facts) known = { pid, startTicks: facts.startTicks };
		return pid;
	};
}

export interface SignalOptions extends Omit<ProcessOwner, "protectedPids"> {
	/** Fresh from {@link protectedTree} for every stop. */
	protectedPids: () => Promise<ReadonlySet<number>>;
	procRoot: string;
	/** Sends the signal. Tests may replace it; production is `process.kill`. */
	kill: (pid: number, signal: NodeJS.Signals) => void;
}

export interface StopOptions extends SignalOptions {
	graceMs?: number;
	pollMs?: number;
}

/**
 * The one way a stop path signals a process (SPEC.md §18.3). It re-reads the
 * process so a reused PID or a protected process is never hit, then checks
 * the start time once more just before the signal. False when the process
 * exited or its PID was reused between the read and the signal.
 */
export async function signalProcess(
	pid: number,
	startTicks: number,
	signal: NodeJS.Signals,
	options: SignalOptions,
): Promise<boolean> {
	const facts = await readProcess(options.procRoot, pid);
	if (!facts) throw new AgentFailure("PROCESS_NOT_FOUND", "no such process");
	if (facts.startTicks !== startTicks) {
		throw new AgentFailure("PROCESS_CHANGED", "the process id was reused");
	}
	const owner = { ...options, protectedPids: await options.protectedPids() };
	if (isProtected(facts, owner)) {
		throw new AgentFailure("PROCESS_PROTECTED", "this process is protected");
	}
	try {
		return await signalIfSame(options.procRoot, pid, startTicks, signal, options.kill);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		if ((error as NodeJS.ErrnoException).code === "EPERM") {
			throw new AgentFailure("PROCESS_PROTECTED", "this process is protected");
		}
		throw error;
	}
}

/**
 * Send `signal` only while `pid` is still the process that started at
 * `startTicks`, read from /proc again just before the kill, so a PID reused
 * since an earlier check is skipped (SPEC.md §24). The microseconds between
 * this read and the kill remain open; that gap is accepted. False when the
 * process is gone or its PID now names another process.
 */
export async function signalIfSame(
	procRoot: string,
	pid: number,
	startTicks: number,
	signal: NodeJS.Signals,
	kill: (pid: number, signal: NodeJS.Signals) => void,
): Promise<boolean> {
	if (await gone(procRoot, pid, startTicks)) return false;
	kill(pid, signal);
	return true;
}

/**
 * Send SIGTERM (SIGKILL when `force`) to one of the student's processes and
 * wait up to the grace for it to go. Never escalates on its own.
 */
export async function stopProcess(
	pid: number,
	request: { startTicks: number; force: boolean },
	options: StopOptions,
): Promise<{ pid: number; exited: boolean }> {
	const signal = request.force ? "SIGKILL" : "SIGTERM";
	if (!(await signalProcess(pid, request.startTicks, signal, options))) {
		return { pid, exited: true };
	}
	const deadline = Date.now() + (options.graceMs ?? STOP_GRACE_MS);
	const pollMs = options.pollMs ?? POLL_MS;
	for (;;) {
		if (await gone(options.procRoot, pid, request.startTicks))
			return { pid, exited: true };
		if (Date.now() >= deadline) return { pid, exited: false };
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}

/**
 * Whether a process has exited, or its PID now names a different process.
 * Reads only `stat`, so it is cheap to poll. A file that cannot be read says
 * nothing about the process, so it is not gone. State Z means the main thread
 * has exited; the process is gone only when no other thread is left, since a
 * zombie leader can still have threads running.
 */
export async function gone(
	procRoot: string,
	pid: number,
	startTicks: number,
): Promise<boolean> {
	const stat = await readStat(procRoot, pid);
	if (stat === "missing") return true;
	if (stat === "unreadable") return false;
	if (stat.startTicks !== startTicks) return true;
	return stat.state === "Z" && (await onlyLeaderLeft(procRoot, pid));
}

/** True when `task` lists no thread but the leader, or is missing. */
async function onlyLeaderLeft(procRoot: string, pid: number): Promise<boolean> {
	try {
		const threads = await readdir(join(procRoot, String(pid), "task"));
		return threads.every((thread) => thread === String(pid));
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}
