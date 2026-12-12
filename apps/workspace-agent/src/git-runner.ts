/**
 * Running git as a child process, with capped output and a timeout. Kept
 * apart from the status and baseline code so project creation can use it
 * without importing the file routes back through git.ts.
 */
import { spawn } from "node:child_process";
import { GIT_TIMEOUT_MS } from "@portikus/contracts";
import { AgentFailure } from "./errors.js";
import { studentEnv } from "./student-env.js";

/** How much git stderr is kept: enough tail to sort a failure, never shown or logged. */
const STDERR_LIMIT = 2048;

export interface GitResult {
	ok: boolean;
	stdout: Buffer;
	stderr: string;
	/** The output passed the byte cap and the child was killed. */
	overflow: boolean;
	/** The timer fired and the child was killed. */
	timedOut: boolean;
	/** The exit status, or null when a signal ended the child. */
	exitCode: number | null;
}

/**
 * Git was killed or timed out before it answered, so a failure says nothing
 * about the repository. A capped read that overflowed is not counted here.
 */
export function gitKilled(result: {
	timedOut: boolean;
	exitCode: number | null;
	overflow: boolean;
}): boolean {
	return result.timedOut || (result.exitCode === null && !result.overflow);
}

/** Kill the whole process group, so any helper git spawned dies with it. */
function killGroup(pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// The child is already gone, which is the outcome we wanted.
	}
}

/**
 * Run git with argv only, never a shell. Output is capped, so a huge blob
 * cannot be buffered without limit; the child is killed once past the cap.
 */
export async function runGit(
	args: string[],
	cwd: string,
	maxBytes: number,
	timeoutMs: number = GIT_TIMEOUT_MS,
	options: {
		config?: readonly string[];
		env?: Readonly<Record<string, string>>;
		/** Exact stdin bytes. Used to hash a symlink target without following it. */
		input?: Buffer;
	} = {},
): Promise<GitResult> {
	// A repository config could name a filesystem monitor. Turn it off (SPEC.md §24.6).
	const configArgs: string[] = ["-c", "core.fsmonitor="];
	for (const item of options.config ?? []) {
		configArgs.push("-c", item);
	}
	return new Promise<GitResult>((resolve, reject) => {
		const child = spawn("git", [...configArgs, ...args], {
			cwd,
			stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"],
			// Its own process group, so a kill reaches helpers too.
			detached: true,
			// Drivers a repository configures are student code (SPEC.md §18.1).
			env: {
				...studentEnv(),
				// Reading status must never write the index or ask for a password.
				GIT_OPTIONAL_LOCKS: "0",
				GIT_TERMINAL_PROMPT: "0",
				LC_ALL: "C",
				...options.env,
			},
		});
		const chunks: Buffer[] = [];
		let size = 0;
		let overflow = false;
		let timedOut = false;
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child.pid);
		}, timeoutMs);

		const stdout = child.stdout;
		const stderrStream = child.stderr;
		if (!stdout || !stderrStream) {
			settled = true;
			clearTimeout(timer);
			killGroup(child.pid);
			reject(new AgentFailure("GIT_FAILED", "could not run git"));
			return;
		}
		if (options.input) {
			const stdin = child.stdin;
			if (!stdin) {
				settled = true;
				clearTimeout(timer);
				killGroup(child.pid);
				reject(new AgentFailure("GIT_FAILED", "could not run git"));
				return;
			}
			stdin.on("error", () => {});
			stdin.end(options.input);
		}

		stdout.on("data", (chunk: Buffer) => {
			if (overflow) return;
			size += chunk.length;
			if (size > maxBytes) {
				overflow = true;
				killGroup(child.pid);
				return;
			}
			chunks.push(chunk);
		});
		stderrStream.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString()).slice(-STDERR_LIMIT);
		});
		child.on("error", (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(new AgentFailure("GIT_FAILED", `could not run git: ${error.message}`));
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({
				ok: code === 0 && !overflow && !timedOut,
				stdout: Buffer.concat(chunks),
				stderr: stderr.trim(),
				overflow,
				timedOut,
				exitCode: code,
			});
		});
	});
}

/**
 * What a read-only Git command returns. Git's stderr is left out, so no
 * caller can put workspace text into a log (STACK.md §15, ADR 0012).
 */
export type ReadGitResult = Omit<GitResult, "stderr">;

/**
 * Settings that stop a read-only command from running anything the
 * repository or its config names (SPEC.md §12.1, §12.6, §24.2). `-c`
 * values outrank every config file and are never written to one.
 * Transports are refused outright, so neither SSH nor a credential helper
 * nor a lazy fetch can start.
 */
const READ_ONLY_CONFIG = [
	"core.hooksPath=/dev/null",
	"core.pager=cat",
	"core.sshCommand=false",
	"core.askPass=",
	"credential.helper=",
	"diff.external=",
	"log.showSignature=false",
	"protocol.allow=never",
];

const READ_ONLY_ENV = {
	GIT_PAGER: "cat",
	GIT_NO_LAZY_FETCH: "1",
};

/**
 * Flags each read-only subcommand gets. A dirty submodule is not looked
 * into: Git would run a status inside it under the submodule's own config,
 * whose filter names this process never lists.
 */
const READ_ONLY_FLAGS: Readonly<Record<string, readonly string[]>> = {
	status: ["--ignore-submodules=dirty"],
	show: ["--no-ext-diff", "--no-textconv"],
};

function unsafeConfig(): AgentFailure {
	return new AgentFailure("GIT_FAILED", "git config cannot be read safely");
}

/**
 * Blank every configured content filter for one invocation. Git runs
 * `filter.<name>.process` even when clean and smudge are blank, refuses a
 * `required` filter with no command, and the name may contain `.` or `_`.
 * It fails closed: when the listing failed or was cut short, or a name
 * cannot be overridden because `git -c` splits at the first `=`, it throws
 * and the read does not run.
 */
async function filterOverrides(cwd: string, timeoutMs: number): Promise<string[]> {
	const listed = await runGit(
		["config", "--get-regexp", "^filter\\."],
		cwd,
		64 * 1024,
		timeoutMs,
	);
	if (listed.timedOut) throw new AgentFailure("GIT_FAILED", "git timed out");
	// Exit 1 with an empty body means there are no filter keys.
	const noFilters =
		listed.exitCode === 1 && listed.stdout.length === 0 && !listed.overflow;
	if (!listed.ok && !noFilters) throw unsafeConfig();
	const names = new Set<string>();
	for (const line of listed.stdout.toString().split("\n")) {
		const key = line.split(/[ \t]/, 1)[0] ?? "";
		const match = /^filter\.(.*)\.[^.]+$/i.exec(key);
		if (!match) continue;
		const name = match[1];
		if (!name || /[\s=]/.test(name)) throw unsafeConfig();
		names.add(name);
	}
	const config: string[] = [];
	for (const name of names) {
		config.push(
			`filter.${name}.clean=`,
			`filter.${name}.smudge=`,
			`filter.${name}.process=`,
			`filter.${name}.required=false`,
		);
	}
	return config;
}

/**
 * The read-only settings for one repository, its filter overrides listed
 * once so every read of one request can reuse them.
 */
export interface ReadOnlyPolicy {
	cwd: string;
	config: readonly string[];
}

export async function readOnlyPolicy(
	cwd: string,
	timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<ReadOnlyPolicy> {
	return {
		cwd,
		config: [...READ_ONLY_CONFIG, ...(await filterOverrides(cwd, timeoutMs))],
	};
}

/** Commands that read no file content, so no filter can run and none need listing. */
function runsNoFilter(args: readonly string[]): boolean {
	const [command, ...operands] = args;
	if (command === "rev-parse") return true;
	return command === "cat-file" && operands.length === 2 && operands[0] === "-t";
}

/**
 * Run a Git command that only reads, under the read-only policy above:
 * no filter, hook, filesystem monitor, external diff, textconv, pager,
 * SSH command or credential helper runs, and no optional lock is taken.
 * Every status and diff read goes through here so the policy cannot be
 * left off one call. Given a directory rather than a policy, the filters
 * are listed for this one read.
 */
export async function readGit(
	args: readonly string[],
	where: string | ReadOnlyPolicy,
	maxBytes: number,
	timeoutMs: number = GIT_TIMEOUT_MS,
): Promise<ReadGitResult> {
	let policy: ReadOnlyPolicy;
	if (typeof where !== "string") policy = where;
	else if (runsNoFilter(args)) policy = { cwd: where, config: READ_ONLY_CONFIG };
	else policy = await readOnlyPolicy(where, timeoutMs);
	const [command = "", ...operands] = args;
	const { stderr: _dropped, ...result } = await runGit(
		[command, ...(READ_ONLY_FLAGS[command] ?? []), ...operands],
		policy.cwd,
		maxBytes,
		timeoutMs,
		{ config: policy.config, env: READ_ONLY_ENV },
	);
	return result;
}
