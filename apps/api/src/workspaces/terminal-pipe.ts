import type { WebSocket } from "@fastify/websocket";
import type { TerminalAttachMode } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { TerminalGoneReason, TerminalServerMessage } from "@portikus/events";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import type { RawData } from "ws";
import type { AgentClient } from "../agent-client.js";
import { dropPresence, PRESENCE_INTERVAL_MS, touchPresence } from "./presence.js";
import { startRelay } from "./socket-relay.js";

// Other modules and tests reach these through the terminal pipe.
export { agentSocketFailure, pipeBackpressure } from "./socket-relay.js";

/**
 * The largest frame the API accepts from a workspace agent's terminal. The
 * agent's output chunks and its 256 KiB history replay are far smaller; the
 * agent is student-controlled, so without a cap one frame could make the API
 * buffer up to the `ws` default of 100 MiB (SPEC.md §24.1).
 */
export const MAX_AGENT_FRAME_BYTES = 1024 * 1024;

/** Input a browser may send before the agent socket is open. */
const MAX_QUEUED_BYTES = 64 * 1024;

/**
 * The words a browser hears when the agent closes its terminal. The agent is
 * student-controlled, so its own reason is never relayed (SPEC.md §24.1).
 */
const TERMINAL_CLOSE_REASONS: ReadonlyMap<number, string> = new Map([
	[1000, "terminal closed"],
	[1001, "agent going away"],
	[1008, "terminal refused"],
	[1009, "frame too large"],
	[1011, "agent error"],
]);

function terminalCloseReason(code: number): string {
	return TERMINAL_CLOSE_REASONS.get(code) ?? "terminal closed";
}

interface PipeOptions {
	db: Kysely<Database>;
	socket: WebSocket;
	agent: AgentClient;
	workspaceId: string;
	terminalId: string;
	connectionId: string;
	log: FastifyBaseLogger;
	sessionToken: string | null;
	cols: number;
	rows: number;
	/** A live help attach's mode, which also decides what the browser may send (ADR 0063). */
	mode?: TerminalAttachMode;
	/**
	 * Checked once a second with the sign-in; a close it returns ends the pipe.
	 * Live help uses it for a session that ended or changed mode elsewhere.
	 */
	stillAllowed?: () => Promise<{ code: number; reason: string } | null>;
	/** False for a helper, whose socket must not keep the workspace awake (SPEC.md §6.4). */
	presence?: boolean;
	/** Hands over a way to end this pipe at once; the returned undo runs when it closes. */
	register?: (end: (code: number, reason: string) => void) => () => void;
}

/**
 * Whether a browser frame may reach the agent. A view attach sends nothing;
 * a type attach sends keystrokes only, never a resize, so the student's
 * terminal keeps the student's size (ADR 0063).
 */
export function acceptsClientFrame(
	mode: TerminalAttachMode | undefined,
	text: string,
): boolean {
	if (mode === undefined) return true;
	if (mode === "view") return false;
	try {
		const frame = JSON.parse(text) as { type?: unknown };
		return frame.type === "input";
	} catch {
		return false;
	}
}

/**
 * Why a terminal's session is gone, judged from the terminals unit's last
 * stop: only a stop after the terminal was created explains it (SPEC.md §9.7).
 */
export function terminalGoneReason(
	exit: { result: string; at: string } | null,
	createdAt: Date,
): TerminalGoneReason | null {
	if (!exit) return null;
	const at = Date.parse(exit.at);
	if (Number.isNaN(at) || at <= createdAt.getTime()) return null;
	return exit.result === "oom-kill" ? "out_of_memory" : "restarted";
}

/** The agent's text frames that end a terminal's attachment. */
function endingFrame(text: string): "gone" | "exit" | "server-gone" | null {
	try {
		const frame = JSON.parse(text) as {
			type?: unknown;
			code?: unknown;
			serverGone?: unknown;
		};
		// An older agent sends no `serverGone`: an ordinary exit.
		if (frame.type === "exit")
			return frame.serverGone === true ? "server-gone" : "exit";
		if (frame.type === "error" && frame.code === "TERMINAL_NOT_FOUND") return "gone";
		return null;
	} catch {
		return null;
	}
}

/** How long a server-gone `exit` waits for the terminals unit's record, and how often it asks. */
const EXIT_RECORD_WAIT_MS = 2000;
const EXIT_RECORD_POLL_MS = 250;

/**
 * The frame the browser gets when the agent ends a terminal's attachment,
 * with a reason when the terminals unit's last stop explains it (SPEC.md
 * §9.7). An `exit` whose tmux server died waits a moment for the record,
 * because the unit writes it only after its processes are gone. Any failure to find out gives the
 * agent's own frame, as before.
 */
async function explainedFrame(
	db: Kysely<Database>,
	agent: AgentClient,
	terminalId: string,
	kind: "gone" | "server-gone",
	waitMs: number,
): Promise<string> {
	const plain =
		kind === "server-gone"
			? JSON.stringify({ type: "exit" })
			: JSON.stringify({ type: "error", code: "TERMINAL_NOT_FOUND" });
	try {
		const row = await db
			.selectFrom("terminals")
			.select("created_at")
			.where("id", "=", terminalId)
			.executeTakeFirst();
		if (!row) return plain;
		const deadline = Date.now() + waitMs;
		while (true) {
			const exit = await agent.terminalsExit();
			const reason = exit ? terminalGoneReason(exit, row.created_at) : null;
			if (exit && reason) {
				const frame: TerminalServerMessage = {
					type: "error",
					code: "TERMINAL_NOT_FOUND",
					reason,
					at: exit.at,
				};
				return JSON.stringify(frame);
			}
			if (Date.now() >= deadline) return plain;
			await new Promise((resolve) => setTimeout(resolve, EXIT_RECORD_POLL_MS));
		}
	} catch {
		// An older agent has no record route; the plain frame still stands.
		return plain;
	}
}

/**
 * Forward frames between one browser socket and one agent attachment. Frames
 * are carried unchanged in both directions (SPEC.md §9.7).
 */
export async function pipeTerminal(options: PipeOptions): Promise<void> {
	const { db, socket, agent, workspaceId, terminalId, connectionId, log, mode } =
		options;
	const presence = options.presence ?? true;

	log.debug({ workspaceId, terminalId, connectionId }, "terminal pipe opened");

	let explaining: Promise<void> = Promise.resolve();
	// The agent is student-controlled, so it gets one record lookup per
	// connection and no more (SPEC.md §24).
	let ending = false;
	let presenceTimer: NodeJS.Timeout | null = null;
	let unregister: (() => void) | undefined;

	function endTerminal(kind: "gone" | "exit" | "server-gone"): void {
		ending = true;
		if (kind === "exit") {
			// An ordinary exit closes the pane at once, with no lookup.
			socket.send(JSON.stringify({ type: "exit" }));
			return;
		}
		const waitMs = kind === "server-gone" ? EXIT_RECORD_WAIT_MS : 0;
		explaining = explainedFrame(db, agent, terminalId, kind, waitMs).then((frame) => {
			if (socket.readyState === socket.OPEN) socket.send(frame);
		});
	}

	const relay = startRelay({
		db,
		socket,
		url: agent.attachUrl(terminalId, options.cols, options.rows, mode),
		authHeader: agent.authHeader(),
		sessionToken: options.sessionToken,
		log,
		maxAgentFrameBytes: MAX_AGENT_FRAME_BYTES,
		maxQueuedBytes: MAX_QUEUED_BYTES,
		queueFullReason: "too much input before the terminal was ready",
		endedReason: "terminal ended",
		browserClosedReason: (browserReason) => browserReason,
		checkSessionOnInput: true,
		stillAllowed: options.stillAllowed,
		browserFrame: (data) => {
			const text = data.toString();
			return acceptsClientFrame(mode, text) ? text : null;
		},
		agentFrame: (data, isBinary, { upstream }) => {
			if (ending) {
				// Nothing follows the end of a terminal; the agent is told to stop.
				upstream.close(1000, "terminal ended");
				return null;
			}
			const kind = isBinary ? null : endingFrame(data.toString());
			if (kind) {
				endTerminal(kind);
				return null;
			}
			return isBinary ? toBuffer(data) : data.toString();
		},
		closeReason: (safeCode) => terminalCloseReason(safeCode),
		// The agent closes straight after saying the session is gone, so
		// the explanation must reach the browser before the close does.
		beforeBrowserClose: () => explaining,
		answersRefusedUpgrade: false,
		failureMessage: "terminal agent socket failed",
		logFields: { workspaceId, terminalId, connectionId },
		onFinish: () => {
			if (presenceTimer) clearInterval(presenceTimer);
			unregister?.();
		},
	});

	if (presence) {
		presenceTimer = setInterval(() => {
			void touchPresence(db, connectionId).catch(() => {});
		}, PRESENCE_INTERVAL_MS);
	}

	unregister = options.register?.((code, reason) => {
		if (!relay.inputStopped) relay.endBrowser(code, reason);
	});

	await relay.done;
	log.debug({ workspaceId, terminalId, connectionId }, "terminal pipe closed");
	if (!presence) return;
	try {
		await dropPresence(db, connectionId);
	} catch (error) {
		log.error({ err: error, connectionId }, "failed to delete workspace connection");
	}
}

function toBuffer(data: RawData): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (Array.isArray(data)) return Buffer.concat(data);
	return Buffer.from(data);
}
