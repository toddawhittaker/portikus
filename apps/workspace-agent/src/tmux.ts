import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	type CodingAgent,
	SCROLLBACK_LINES,
	type TerminalAttachMode,
	TerminalId,
	type TerminalTheme,
} from "@portikus/contracts";
import { AgentFailure } from "./errors.js";
import { isInside } from "./inside.js";
import { collectProcessTree, processesWithEnv, stopProcesses } from "./process-tree.js";

const run = promisify(execFile);

/** Which tmux server the agent talks to (SPEC.md §9.7). */
export interface TmuxServer {
	/** The socket name, `portikus` in a workspace; tests pass their own. */
	socketName: string;
	/**
	 * True when the terminals unit runs the server. The agent then never
	 * starts one, so a missing server is an error rather than a new server
	 * in the agent's own cgroup.
	 */
	external: boolean;
}

/**
 * `-f /dev/null` so a student's `~/.tmux.conf` can never break a terminal:
 * every option the agent needs is set on each `new-session` instead.
 */
function serverArgs(server: TmuxServer): string[] {
	return [
		"-L",
		server.socketName,
		"-f",
		"/dev/null",
		...(server.external ? ["-N"] : []),
	];
}

/** How long any one tmux command may take before it is killed. */
const TMUX_TIMEOUT_MS = 5000;

/**
 * The wrapper every ordinary terminal starts in (SPEC.md §9.7). It ships in
 * this package, so it reaches every workspace through the agent's bind mount.
 */
export const SHELL_WRAPPER = fileURLToPath(
	new URL("../scripts/portikus-shell", import.meta.url),
);

/** The tmux session name for a terminal (SPEC.md §9.7). */
export function sessionName(id: string): string {
	if (!TerminalId.safeParse(id).success) {
		throw new AgentFailure("TERMINAL_NOT_FOUND", "invalid terminal id");
	}
	return `pk-${id}`;
}

/** The command line every attachment uses, so both sides agree on the socket. */
export function attachArgs(
	id: string,
	server: TmuxServer,
	mode?: TerminalAttachMode,
	waitForSize = false,
): string[] {
	const args = [...serverArgs(server), "attach-session", "-t", sessionName(id)];
	// A helper never sizes the student's window; a viewer cannot type either
	// (docs/SPEC.md §9.7, live help input rules).
	if (mode === "view") args.push("-f", "read-only,ignore-size");
	else if (mode === "type" || waitForSize) args.push("-f", "ignore-size");
	return args;
}

/**
 * How much output one tmux command may produce. A history capture is the only
 * large one, and it is cut to a much smaller budget straight afterwards; this
 * is the ceiling that keeps a pathological pane from being read into memory in
 * the first place.
 */
const TMUX_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * tmux's answers that mean "that session or server is not there". A server
 * started with -D that has no sessions says "no current target".
 */
const MISSING =
	/can't find session|no current target|no server running|error connecting/;

/** Thrown for a missing session or server, so callers can tell it from a real failure. */
class TmuxMissing extends AgentFailure {}

async function tmux(
	args: string[],
	server: TmuxServer,
	input?: string,
): Promise<string> {
	try {
		const running = run("tmux", [...serverArgs(server), ...args], {
			maxBuffer: TMUX_MAX_OUTPUT_BYTES,
			timeout: TMUX_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
		if (input !== undefined) running.child.stdin?.end(input);
		const { stdout } = await running;
		return stdout;
	} catch (error) {
		const failure = error as { stderr?: unknown; killed?: boolean; signal?: unknown };
		if (failure.killed && failure.signal === "SIGKILL") {
			throw new AgentFailure("TMUX_FAILED", "tmux did not answer in time");
		}
		const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
		if (server.external && /no server running|error connecting/.test(stderr)) {
			throw new TmuxMissing(
				"TMUX_FAILED",
				"The terminal service is not running; it restarts on its own within seconds.",
			);
		}
		if (MISSING.test(stderr)) throw new TmuxMissing("TMUX_FAILED", stderr);
		throw new AgentFailure("TMUX_FAILED", stderr || String(error));
	}
}

/**
 * Resolve the working directory of a new terminal and refuse anything that
 * leaves the workspace home, symlinks included (SPEC.md §24.6).
 */
async function resolveCwd(cwd: string, homeDir: string): Promise<string> {
	if (!isAbsolute(cwd)) {
		throw new AgentFailure("INVALID_CWD", "cwd must be an absolute path");
	}
	let real: string;
	let home: string;
	try {
		real = await realpath(cwd);
		home = await realpath(homeDir);
	} catch {
		throw new AgentFailure("INVALID_CWD", "cwd does not exist");
	}
	if (!isInside(home, real)) {
		throw new AgentFailure("INVALID_CWD", "cwd is outside the workspace home");
	}
	const info = await stat(real);
	if (!info.isDirectory()) {
		throw new AgentFailure("INVALID_CWD", "cwd is not a directory");
	}
	return real;
}

/**
 * Settings that belong to the tmux server rather than one session. They are
 * passed on the same command line as `new-session`, in front of it: tmux
 * starts the server for the whole list, so the options are in place before
 * the session's window exists.
 *
 * The terminal overrides take three capabilities away from the terminal tmux
 * thinks it is drawing on, so that the browser's own scrollback fills up
 * (SPEC.md §9.7). `smcup`/`rmcup` switch to the alternate screen, which in
 * xterm.js has no scrollback at all and turns the wheel into arrow keys.
 * `indn`/`rin` scroll by N lines in place, which xterm.js does not save.
 * Without them tmux uses plain line feeds at the bottom of the screen, and
 * those do get saved. tmux never passes on the erase-scrollback that `clear`
 * sends, so the agent's pane pipes, with the pane watcher as a fallback,
 * tell the browser instead.
 *
 * `history-limit` has to be global and set first: tmux reads it when a window
 * is created, so setting it on a session afterwards leaves that session's
 * pane on tmux's default of 2000 lines.
 *
 * `set-clipboard on` makes tmux pass an OSC 52 copy request from a program in
 * the pane through to the browser; its default of `external` drops it, so a
 * coding agent's "press c to copy the login URL" does nothing.
 *
 * `focus-events on` makes tmux forward focus in and out to those programs, so
 * Claude Code stops warning about it on first launch.
 */
function serverOptionArgs(): string[] {
	return [
		"set-option",
		"-s",
		"terminal-overrides",
		"*:smcup@:rmcup@:indn@:rin@",
		";",
		"set-option",
		"-s",
		"set-clipboard",
		"on",
		";",
		"set-option",
		"-s",
		"focus-events",
		"on",
		";",
		"set-option",
		"-g",
		"history-limit",
		String(SCROLLBACK_LINES),
		";",
	];
}

/**
 * The most bytes of history a replay sends. This, not the line count, is the
 * limit that holds: a line can be any length, and escape sequences make it
 * longer again.
 */
const HISTORY_BYTES = 256 * 1024;

/**
 * The tail of `text` that fits in the budget, starting at a line boundary.
 * The newest lines are the ones worth keeping, so the cut is at the front.
 */
function newestLinesWithin(text: string, budget: number): string {
	if (Buffer.byteLength(text, "utf8") <= budget) return text;
	const kept = Buffer.from(text, "utf8").subarray(-budget).toString("utf8");
	const boundary = kept.indexOf("\n");
	// A single line longer than the whole budget leaves no boundary to cut at.
	return boundary === -1 ? "" : kept.slice(boundary + 1);
}

/**
 * The lines that have scrolled off the top of a terminal's visible screen, as
 * a terminal would print them: escape sequences kept, wrapped lines joined,
 * and CRLF endings. Empty when the terminal has no history yet.
 *
 * A re-attaching tmux repaints only the visible screen, so without this a
 * reload leaves the student with nothing above the prompt.
 */
export async function captureHistory(id: string, server: TmuxServer): Promise<string> {
	const name = sessionName(id);
	const size = Number.parseInt(
		(
			await tmux(["display-message", "-p", "-t", name, "#{history_size}"], server)
		).trim(),
		10,
	);
	if (!Number.isFinite(size) || size <= 0) return "";
	const text = await tmux(
		[
			"capture-pane",
			"-p",
			"-e",
			"-J",
			"-S",
			`-${Math.min(size, SCROLLBACK_LINES)}`,
			"-E",
			"-1",
			"-t",
			name,
		],
		server,
	);
	if (text === "") return "";
	// CRLF first, then the cut, so the budget is what actually goes on the
	// wire rather than what tmux printed.
	const lines = `${text.replace(/\n$/, "").replace(/\n/g, "\r\n")}\r\n`;
	return newestLinesWithin(lines, HISTORY_BYTES);
}

export interface TmuxSession {
	id: string;
	cwd: string;
}

/**
 * The only commands a launcher may start (SPEC.md §10.2). The request names
 * an agent, never a command string.
 */
export function commandForAgent(agent: CodingAgent): string[] {
	switch (agent) {
		case "claude":
			return ["claude"];
		case "codex":
			return ["codex"];
	}
}

/**
 * The chat host's entry point. It ships in this package, so it reaches
 * every workspace through the agent's bind mount, as the shell wrapper does.
 */
const CHAT_HOST_ENTRY = fileURLToPath(new URL("./chat/main.js", import.meta.url));

/** Names Codex as a chat tab's agent; a chat without it runs Claude. */
const CODEX_CHAT_FLAG = "--agent=codex";

/**
 * The command of a chat tab's tmux session: the chat host on the agent's
 * own Node, in place of the CLI (SPEC.md §10.2, §10.8):
 * `<id> [--agent=codex] [<ended id>]`. `resumeChatOf` names the ended chat
 * whose conversation this one continues.
 */
export function chatHostCommand(
	id: string,
	resumeChatOf?: string,
	agent: CodingAgent = "claude",
): string[] {
	const ids = resumeChatOf === undefined ? [id] : [id, resumeChatOf];
	if (!ids.every((each) => TerminalId.safeParse(each).success)) {
		throw new AgentFailure("TERMINAL_NOT_FOUND", "invalid terminal id");
	}
	const flag = agent === "codex" ? [CODEX_CHAT_FLAG] : [];
	return [process.execPath, CHAT_HOST_ENTRY, id, ...flag, ...ids.slice(1)];
}

/** The chat host's own arguments, as `chatHostCommand` wrote them. */
export function chatHostArgs(args: readonly string[]): {
	terminalId: string;
	agent: CodingAgent;
	resumeChatOf: string | undefined;
} {
	const [terminalId, ...rest] = args;
	const codex = rest[0] === CODEX_CHAT_FLAG;
	const resumeChatOf = codex ? rest[1] : rest[0];
	return {
		terminalId: TerminalId.parse(terminalId),
		agent: codex ? "codex" : "claude",
		resumeChatOf:
			resumeChatOf === undefined ? undefined : TerminalId.parse(resumeChatOf),
	};
}

export interface SessionBaseline {
	baselineObjectId: string | null;
	baselineHead: string | null;
}

/** The institution's keys a coding agent session may carry (SPEC.md §10.6). */
const INSTITUTIONAL_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"] as const;

/** What a launcher adds to one new session (SPEC.md §10.2, §10.6, §10.9). */
export interface SessionLaunch {
	/** Argv tmux runs instead of a login shell. Absent for an ordinary terminal. */
	command?: readonly string[];
	/**
	 * Institution keys for this session only. Passed to tmux with `-e` on
	 * standard input, never on a command line, and never written down.
	 */
	institutionalEnv?: Partial<Record<(typeof INSTITUTIONAL_KEYS)[number], string>>;
	/**
	 * Records the review baseline in the resolved project directory before
	 * tmux starts. Supplied by the server so this file does not import git.
	 */
	recordBaseline?: (dir: string) => Promise<SessionBaseline>;
}

const EMPTY_BASELINE: SessionBaseline = {
	baselineObjectId: null,
	baselineHead: null,
};

/**
 * One argument in tmux's command language, for a command read from standard
 * input. Inside double quotes tmux still reads `\\`, `"`, `$` and a leading
 * `~`, so each is escaped; a line break would end the command.
 */
function tmuxWord(arg: string): string {
	if (/[\0\n\r]/.test(arg)) {
		throw new AgentFailure("BAD_REQUEST", "invalid argument");
	}
	return `"${arg.replace(/[\\"$~]/g, (c) => `\\${c}`)}"`;
}

/**
 * Run one tmux command that carries a key without putting the key in any
 * process's argv (SPEC.md §10.6, §24.8): the command goes to tmux on standard
 * input. A tmux server keeps the argv of the command that started it for its
 * whole life, and every process can read argv, so `-e KEY=value` on the
 * command line would show the key to anyone who runs `ps`. `start` first
 * starts the server, which reading commands does not do on its own.
 */
async function tmuxKeyed(
	command: string[],
	server: TmuxServer,
	start: string[] = [],
): Promise<void> {
	await tmux(
		[...start, ...(start.length > 0 ? ["start-server", ";"] : []), "source-file", "-"],
		server,
		`${command.map(tmuxWord).join(" ")}\n`,
	);
}

/** `-e` flags for the two institutional keys, and nothing else. */
function credentialArgs(env: SessionLaunch["institutionalEnv"]): string[] {
	if (!env) return [];
	const args: string[] = [];
	for (const name of INSTITUTIONAL_KEYS) {
		const value = env[name];
		if (value === undefined) continue;
		if (value.includes("\0") || value.includes("\n")) {
			throw new AgentFailure("BAD_REQUEST", "invalid credential");
		}
		args.push("-e", `${name}=${value}`);
	}
	return args;
}

/** Every `pk-*` session on this tmux server (SPEC.md §9.7). */
export async function listSessions(server: TmuxServer): Promise<TmuxSession[]> {
	let stdout: string;
	try {
		stdout = await tmux(
			["list-sessions", "-F", "#{session_name}\t#{session_path}"],
			server,
		);
	} catch (error) {
		// No server running yet means no sessions; a timeout is a real failure.
		if (error instanceof TmuxMissing) return [];
		throw error;
	}
	const sessions: TmuxSession[] = [];
	for (const line of stdout.split("\n")) {
		const [name, cwd] = line.split("\t");
		if (!name?.startsWith("pk-")) continue;
		sessions.push({ id: name.slice(3), cwd: cwd ?? "" });
	}
	return sessions;
}

/**
 * True when the terminals unit's tmux server is gone (SPEC.md §9.7). Only in
 * external mode: otherwise tmux exits on its own after the last session.
 */
export async function tmuxServerGone(server: TmuxServer): Promise<boolean> {
	if (!server.external) return false;
	try {
		await tmux(["list-sessions", "-F", "#{session_name}"], server);
		return false;
	} catch (error) {
		return error instanceof TmuxMissing;
	}
}

export async function hasSession(id: string, server: TmuxServer): Promise<boolean> {
	try {
		await tmux(["has-session", "-t", sessionName(id)], server);
		return true;
	} catch (error) {
		if (error instanceof TmuxMissing) return false;
		throw error;
	}
}

/** The tmux server's PID on this socket, or null when no server runs. */
export async function serverPid(server: TmuxServer): Promise<number | null> {
	try {
		const pid = Number(
			(await tmux(["display-message", "-p", "#{pid}"], server)).trim(),
		);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
	} catch {
		return null;
	}
}

/** Create the tmux session that backs one terminal (SPEC.md §9.7, §10.2). */
export async function createSession(
	id: string,
	cwd: string,
	homeDir: string,
	theme: TerminalTheme,
	timezone: string,
	server: TmuxServer,
	launch?: SessionLaunch,
): Promise<TmuxSession & SessionBaseline> {
	const name = sessionName(id);
	const real = await resolveCwd(cwd, homeDir);
	// The baseline is recorded before the agent can write (SPEC.md §10.9).
	// A failure here still starts the CLI.
	let baseline = EMPTY_BASELINE;
	if (launch?.command && launch.recordBaseline) {
		try {
			baseline = await launch.recordBaseline(real);
		} catch {
			baseline = EMPTY_BASELINE;
		}
	}
	const command = launch?.command;
	try {
		await createTmuxSession(name, real, theme, timezone, server, command, launch);
	} catch (error) {
		// A half-made session would linger as an orphan terminal.
		await tmux(["kill-session", "-t", name], server).catch(() => undefined);
		throw error;
	}
	return { id, cwd: real, ...baseline };
}

function terminalMark(name: string): string {
	return `PORTIKUS_TERMINAL=${name}`;
}

async function createTmuxSession(
	name: string,
	real: string,
	theme: TerminalTheme,
	timezone: string,
	server: TmuxServer,
	command: readonly string[] | undefined,
	launch: SessionLaunch | undefined,
): Promise<void> {
	// Keys ride on this session only, and only for an agent command (SPEC.md §10.6).
	const keys = command ? credentialArgs(launch?.institutionalEnv) : [];
	const session = [
		"new-session",
		"-d",
		"-s",
		name,
		"-c",
		real,
		// Programs that pick a theme by auto-detection, Claude Code among
		// them, read COLORFGBG. The value is the foreground and background as
		// ANSI colour numbers, so a light terminal is dark text on light.
		// A shell already running keeps what it started with; only a new
		// terminal gets the new value.
		"-e",
		`COLORFGBG=${theme === "light" ? "0;15" : "15;0"}`,
		// The shell runs in the owner's zone. A terminal opened after the
		// setting changed gets it without a restart; one already
		// running keeps the zone it started with.
		"-e",
		`TZ=${timezone}`,
		// Marks everything the terminal starts, so closing it can find a
		// `setsid` child that left its session (SPEC.md §9.7).
		"-e",
		terminalMark(name),
		...keys,
		// An ordinary terminal starts in the wrapper, which clears TMUX and
		// survives a ~/.bashrc that exits (SPEC.md §9.7).
		...(command ?? [SHELL_WRAPPER]),
	];
	if (keys.length > 0) await tmuxKeyed(session, server, serverOptionArgs());
	else await tmux([...serverOptionArgs(), ...session], server);
	// `latest` sizes the session to the most recent client, so a second
	// attachment does not shrink the terminal to the smallest window.
	await tmux(["set-option", "-t", name, "window-size", "latest"], server);
	await tmux(["set-option", "-t", name, "status", "off"], server);
	// The area outside a smaller window is blank rather than tmux's dots.
	await tmux(["set-option", "-t", name, "fill-character", " "], server);
}

/**
 * Run the other coding agent's chat host in a chat tab's session, in place
 * of the one running, after that one has prepared the handoff (SPEC.md
 * §10.8). The session, its id and its directory stay; the old agent's key
 * leaves the session and only the new agent's arrives (§10.6).
 */
export async function respawnChatHost(
	id: string,
	agent: CodingAgent,
	institutionalEnv: SessionLaunch["institutionalEnv"],
	server: TmuxServer,
): Promise<void> {
	const name = sessionName(id);
	const command = chatHostCommand(id, undefined, agent);
	const cwd = (
		await tmux(["display-message", "-p", "-t", name, "#{session_path}"], server)
	).trim();
	// Fail closed: a key that cannot be taken out must not reach the other agent.
	for (const key of INSTITUTIONAL_KEYS) {
		await tmux(["set-environment", "-t", name, "-u", key], server);
	}
	const keys = credentialArgs(institutionalEnv);
	const respawn = [
		"respawn-pane",
		"-k",
		"-t",
		name,
		...(cwd === "" ? [] : ["-c", cwd]),
		...keys,
		...command,
	];
	if (keys.length > 0) await tmuxKeyed(respawn, server);
	else await tmux(respawn, server);
}

/**
 * Let the attach client running as `clientPid` size the window, and make it
 * the session's latest so its size wins under `window-size latest` (SPEC.md
 * §9.7). tmux only moves `latest` on input or a changed size, so a browser
 * re-sending the size it already has needs this to win. False when the
 * client is not listed yet, as just after it is spawned.
 */
export async function claimWindowSize(
	id: string,
	clientPid: number,
	server: TmuxServer,
): Promise<boolean> {
	const name = sessionName(id);
	const clients = await tmux(
		["list-clients", "-t", name, "-F", "#{client_pid}\t#{client_tty}"],
		server,
	);
	for (const line of clients.split("\n")) {
		const [pid, tty] = line.split("\t");
		if (Number(pid) === clientPid && tty) {
			await tmux(["refresh-client", "-t", tty, "-f", "!ignore-size"], server);
			await tmux(["switch-client", "-c", tty, "-t", name], server);
			return true;
		}
	}
	return false;
}

export interface PaneState {
	/** The pane's working directory (SPEC.md §9.3). */
	path: string | null;
	/** True while a full-screen program holds the pane (SPEC.md §9.7). */
	alternate: boolean;
	/** Lines in tmux's own history; `clear` empties it. */
	history: number;
	/** The window's size, which a live-help helper's terminal copies. */
	cols: number;
	rows: number;
}

/**
 * What the browser needs to know about every terminal's pane, keyed by
 * terminal id. One tmux call for the whole workspace, because this is polled
 * several times a second and a workspace can have twenty terminals.
 */
export async function listPanes(server: TmuxServer): Promise<Map<string, PaneState>> {
	const stdout = await tmux(
		[
			"list-panes",
			"-a",
			"-F",
			"#{session_name}\t#{pane_current_path}\t#{alternate_on}\t#{history_size}\t#{window_width}\t#{window_height}",
		],
		server,
	);
	const panes = new Map<string, PaneState>();
	for (const line of stdout.split("\n")) {
		const [name, path = "", alternate = "", history = "", cols = "", rows = ""] =
			line.split("\t");
		if (!name?.startsWith("pk-")) continue;
		panes.set(name.slice(3), {
			path: path === "" ? null : path,
			alternate: alternate === "1",
			history: Number(history) || 0,
			cols: Number(cols) || 0,
			rows: Number(rows) || 0,
		});
	}
	return panes;
}

/**
 * Copy a pane's output into a FIFO the agent reads (SPEC.md §9.7). Without
 * `-o`, tmux closes any pipe the pane already has first, so this also
 * replaces a dead pipe left by an earlier agent.
 */
export async function pipePane(
	name: string,
	fifo: string,
	server: TmuxServer,
): Promise<void> {
	// tmux runs the command through sh, so the path is single-quoted.
	if (fifo.includes("'")) {
		throw new AgentFailure("TMUX_FAILED", "unsafe pipe path");
	}
	await tmux(["pipe-pane", "-O", "-t", name, `exec cat > '${fifo}'`], server);
}

export async function killSession(id: string, server: TmuxServer): Promise<void> {
	await tmux(["kill-session", "-t", sessionName(id)], server);
}

/**
 * Close a terminal and stop everything its shell started, `nohup` and
 * `setsid` children included (SPEC.md §9.7). The tree is collected before
 * the session goes, while the shell is still its root. Resolves once the
 * session is gone; the processes are stopped in the background.
 */
export async function closeSession(
	id: string,
	server: TmuxServer,
): Promise<{ stopped: Promise<void> }> {
	const name = sessionName(id);
	const pid = Number.parseInt(
		(await tmux(["display-message", "-p", "-t", name, "#{pane_pid}"], server)).trim(),
		10,
	);
	const tree = Number.isInteger(pid) ? await collectProcessTree(pid) : [];
	const inTree = new Set(tree.map((entry) => entry.pid));
	for (const entry of processesWithEnv(terminalMark(name))) {
		if (!inTree.has(entry.pid)) tree.push(entry);
	}
	await killSession(id, server);
	return { stopped: stopProcesses(tree, undefined, pid) };
}
