import { type ChildProcess, spawn } from "node:child_process";
import { AgentFailure } from "./errors.js";

/** How much of ripgrep's stderr is kept, enough for its error heading. */
const STDERR_TAIL_CHARS = 4096;

/**
 * A cap on ripgrep processes running at once for one kind of search. One
 * agent serves one workspace, so this is the per-workspace cap.
 */
export class RipgrepSlots {
	running = 0;

	constructor(readonly max: number) {}
}

export interface RipgrepOptions {
	args: string[];
	cwd?: string;
	/** What ends one record of ripgrep's output. */
	separator: "\n" | "\0";
	slots: RipgrepSlots;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Test seam: receives the ripgrep child as soon as it is spawned. */
	onChild?: (child: ChildProcess) => void;
}

/** Lets a record handler stop the run, and tells it when the run has stopped. */
export interface RipgrepControl {
	readonly stopped: boolean;
	stop(): void;
}

export interface RipgrepResult {
	/** ripgrep's exit code, or null when it was killed. */
	code: number | null;
	/** True once the run was stopped by a handler, the timeout or the signal. */
	stopped: boolean;
	timedOut: boolean;
	/** The tail of ripgrep's stderr, which is never logged. */
	stderr: string;
}

/**
 * Run ripgrep with `args` and hand each non-empty record to `onRecord`. A
 * timeout, an abort or the handler's own stop kills it. A config file could
 * otherwise inject flags such as --pre, so none is read. Refuses with BUSY
 * when every slot is taken; rejects with the spawn error when rg cannot start.
 */
export async function runRipgrep(
	options: RipgrepOptions,
	onRecord: (record: string, control: RipgrepControl) => void,
): Promise<RipgrepResult> {
	const { slots } = options;
	if (slots.running >= slots.max) {
		throw new AgentFailure("BUSY", "too many searches are running");
	}
	const child = spawn("rg", options.args, {
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, RIPGREP_CONFIG_PATH: "" },
	});
	slots.running += 1;
	options.onChild?.(child);

	let stopped = false;
	let timedOut = false;
	const control: RipgrepControl = {
		get stopped() {
			return stopped;
		},
		stop() {
			if (!stopped) {
				stopped = true;
				child.kill("SIGKILL");
			}
		},
	};
	const timer = setTimeout(() => {
		timedOut = true;
		control.stop();
	}, options.timeoutMs);
	const onAbort = () => control.stop();
	options.signal?.addEventListener("abort", onAbort, { once: true });

	let pending = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		const records = (pending + chunk).split(options.separator);
		pending = records.pop() ?? "";
		for (const record of records) {
			if (record !== "") onRecord(record, control);
		}
	});
	// Read so a noisy run cannot stall ripgrep; only the tail is kept.
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
	});

	try {
		const code = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("close", (exitCode) => resolve(exitCode));
		});
		if (!stopped && pending !== "") onRecord(pending, control);
		return { code, stopped, timedOut, stderr };
	} finally {
		slots.running -= 1;
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	}
}
