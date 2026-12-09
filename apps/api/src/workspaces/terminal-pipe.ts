import type { WebSocket } from "@fastify/websocket";
import { sessionGate } from "@portikus/auth";
import { CloseCode, type TerminalAttachMode } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { TerminalGoneReason, TerminalServerMessage } from "@portikus/events";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import WebSocketClient, { type RawData } from "ws";
import type { AgentClient } from "../agent-client.js";
import { loadOpenSession } from "../sessions/rotate.js";
import { dropPresence, PRESENCE_INTERVAL_MS, touchPresence } from "./presence.js";

/** How often an attached socket re-checks that its session still exists (SPEC.md §5.3). */
export const SESSION_CHECK_INTERVAL_MS = 1000;

/** Pause the agent socket once this much output is waiting on the browser socket. */
const HIGH_WATER_BYTES = 1024 * 1024;

/** Resume once the browser socket has drained back below this. */
const LOW_WATER_BYTES = 256 * 1024;

/**
 * The largest frame the API accepts from a workspace agent's terminal. The
 * agent's output chunks and its 256 KiB history replay are far smaller; the
 * agent is student-controlled, so without a cap one frame could make the API
 * buffer up to the `ws` default of 100 MiB (SPEC.md §24.1).
 */
export const MAX_AGENT_FRAME_BYTES = 1024 * 1024;

/** How often a paused pipe checks whether the browser socket has drained. */
const DRAIN_POLL_MS = 50;

/** Input a browser may send before the agent socket is open. */
const MAX_QUEUED_BYTES = 64 * 1024;

/**
 * Frames a browser may queue before the agent socket is open, so a flood of
 * tiny frames is capped as well as their bytes (SPEC.md §24.1).
 */
export const MAX_QUEUED_FRAMES = 256;

/** How long an agent socket may take to answer the upgrade. */
export const AGENT_HANDSHAKE_TIMEOUT_MS = 5000;

/** Close codes a WebSocket peer is allowed to send on. */
export function safeCloseCode(code: number): number {
	if (code === 1000 || (code >= 1001 && code <= 1003)) return code;
	if (code >= 1007 && code <= 1011) return code;
	if (code >= 3000 && code <= 4999) return code;
	return 1000;
}

/**
 * A fixed name for why an agent socket failed, for the log line. The error
 * itself is never logged: Node keeps the agent's raw reply bytes on a parse
 * error as `rawPacket` (STACK.md §15, ADR 0012).
 */
export function agentSocketFailure(error: Error): string {
	const code = (error as { code?: unknown }).code;
	if (typeof code !== "string") return "other";
	if (code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") return "frame too large";
	if (code.startsWith("HPE_")) return "malformed handshake";
	if (code.startsWith("WS_ERR_")) return "protocol error";
	if (code === "ECONNREFUSED") return "connection refused";
	if (code === "ECONNRESET") return "connection reset";
	return "other";
}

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
 * Stop reading `upstream` while `socket` is backed up, so a runaway process
 * cannot fill the control plane's memory (SPEC.md §9.7, §24.1). Used with the
 * agent socket as `upstream` for output, and with the two swapped for input.
 * `cancel` stops any drain poll still running.
 */
export function pipeBackpressure(
	socket: { bufferedAmount: number },
	upstream: { pause: () => void; resume: () => void },
	limits: { high: number; low: number; pollMs: number } = {
		high: HIGH_WATER_BYTES,
		low: LOW_WATER_BYTES,
		pollMs: DRAIN_POLL_MS,
	},
): { apply: () => void; cancel: () => void } {
	let drainTimer: NodeJS.Timeout | null = null;

	// Resumes a paused upstream too: a paused socket never reads the agent's
	// close reply, so closing it would hang for ws's 30 s close timeout.
	function cancel(): void {
		if (!drainTimer) return;
		clearInterval(drainTimer);
		drainTimer = null;
		upstream.resume();
	}

	return {
		apply() {
			if (drainTimer) return;
			if (socket.bufferedAmount <= limits.high) return;
			upstream.pause();
			drainTimer = setInterval(() => {
				if (socket.bufferedAmount >= limits.low) return;
				cancel();
			}, limits.pollMs);
		},
		cancel,
	};
}

/**
 * Forward frames between one browser socket and one agent attachment. Frames
 * are carried unchanged in both directions (SPEC.md §9.7).
 */
export async function pipeTerminal(options: PipeOptions): Promise<void> {
	const {
		db,
		socket,
		agent,
		workspaceId,
		terminalId,
		connectionId,
		sessionToken,
		log,
		mode,
	} = options;
	const presence = options.presence ?? true;

	log.debug({ workspaceId, terminalId, connectionId }, "terminal pipe opened");

	const upstream = new WebSocketClient(
		agent.attachUrl(terminalId, options.cols, options.rows, mode),
		{
			headers: { authorization: agent.authHeader() },
			handshakeTimeout: AGENT_HANDSHAKE_TIMEOUT_MS,
			maxPayload: MAX_AGENT_FRAME_BYTES,
		},
	);

	// Frames can arrive before the agent socket finishes connecting.
	const queued: string[] = [];
	let queuedBytes = 0;
	let closed = false;
	let lastSessionCheck = Date.now();
	let explaining: Promise<void> = Promise.resolve();
	// The agent is student-controlled, so it gets one record lookup per
	// connection and no more (SPEC.md §24).
	let ending = false;
	// Set once the API ends the browser socket. ws keeps delivering frames
	// for up to 30 seconds while it waits for the peer's close, so nothing
	// after this point may reach the agent (SPEC.md §24).
	let inputStopped = false;

	const backpressure = pipeBackpressure(socket, upstream);
	// The reverse direction: an agent that stops reading must stop the API
	// reading the browser (SPEC.md §24.1).
	const inbound = pipeBackpressure(upstream, socket);

	// close(), not terminate(), so the web client still hears the code.
	function endBrowser(code: number, reason: string): void {
		inputStopped = true;
		queued.length = 0;
		if (
			upstream.readyState === WebSocketClient.OPEN ||
			upstream.readyState === WebSocketClient.CONNECTING
		) {
			upstream.close(1000, "terminal ended");
		}
		socket.close(code, reason);
	}

	const presenceTimer = presence
		? setInterval(() => {
				void touchPresence(db, connectionId).catch(() => {});
			}, PRESENCE_INTERVAL_MS)
		: null;

	const unregister = options.register?.((code, reason) => {
		if (!inputStopped) endBrowser(code, reason);
	});

	async function sessionStillValid(): Promise<boolean> {
		lastSessionCheck = Date.now();
		const user = sessionToken ? await loadOpenSession(db, sessionToken) : null;
		if (!user || sessionGate(user)) {
			endBrowser(CloseCode.SESSION_ENDED, "session revoked");
			return false;
		}
		const refused = options.stillAllowed ? await options.stillAllowed() : null;
		if (!refused) return true;
		if (!inputStopped) endBrowser(refused.code, refused.reason);
		return false;
	}

	// Frames that arrive while the agent socket is still connecting are held.
	function sendToAgent(text: string): void {
		if (upstream.readyState === WebSocketClient.OPEN) {
			upstream.send(text);
			inbound.apply();
			return;
		}
		// An empty frame carries nothing, so it is not held (SPEC.md §24.1).
		if (upstream.readyState !== WebSocketClient.CONNECTING || text === "") return;
		queuedBytes += Buffer.byteLength(text);
		if (queuedBytes > MAX_QUEUED_BYTES || queued.length >= MAX_QUEUED_FRAMES) {
			endBrowser(1009, "too much input before the terminal was ready");
			return;
		}
		queued.push(text);
	}

	function sendToBrowser(data: RawData, isBinary: boolean): void {
		if (socket.readyState !== socket.OPEN) return;
		if (ending) {
			// Nothing follows the end of a terminal; the agent is told to stop.
			upstream.close(1000, "terminal ended");
			return;
		}
		const kind = isBinary ? null : endingFrame(data.toString());
		if (kind) {
			endTerminal(kind);
			return;
		}
		socket.send(isBinary ? toBuffer(data) : data.toString(), { binary: isBinary });
		backpressure.apply();
	}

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

	const sessionTimer = setInterval(() => {
		void sessionStillValid().catch(() => {});
	}, SESSION_CHECK_INTERVAL_MS);

	const done = new Promise<void>((resolve) => {
		function finish(): void {
			if (closed) return;
			closed = true;
			if (presenceTimer) clearInterval(presenceTimer);
			clearInterval(sessionTimer);
			unregister?.();
			backpressure.cancel();
			inbound.cancel();
			resolve();
		}

		socket.on("message", (data: RawData) => {
			if (inputStopped) return;
			const text = data.toString();
			// Revocation must take effect at once, but one check a second is
			// enough for a stream of keystrokes (SPEC.md §5.3).
			if (Date.now() - lastSessionCheck >= SESSION_CHECK_INTERVAL_MS) {
				void sessionStillValid().catch(() => {});
			}
			if (!acceptsClientFrame(mode, text)) return;
			sendToAgent(text);
		});

		socket.on("close", (code: number, reason: Buffer) => {
			if (
				upstream.readyState === WebSocketClient.OPEN ||
				upstream.readyState === WebSocketClient.CONNECTING
			) {
				upstream.close(safeCloseCode(code), reason.toString());
			}
			finish();
		});

		socket.on("error", () => finish());

		upstream.on("open", () => {
			for (const frame of queued.splice(0)) upstream.send(frame);
			queuedBytes = 0;
			inbound.apply();
		});

		upstream.on("message", sendToBrowser);

		upstream.on("close", (code: number) => {
			// The agent closes straight after saying the session is gone, so
			// the explanation must reach the browser before the close does.
			void explaining.then(() => {
				if (socket.readyState === socket.OPEN) {
					const safe = safeCloseCode(code);
					socket.close(safe, terminalCloseReason(safe));
				}
				finish();
			});
		});

		upstream.on("error", (error: Error) => {
			// The browser closing first aborts a still-connecting agent socket,
			// which is the normal path and not a failure.
			const line = {
				failure: agentSocketFailure(error),
				workspaceId,
				terminalId,
				connectionId,
			};
			if (closed || inputStopped) log.info(line, "terminal agent socket failed");
			else log.error(line, "terminal agent socket failed");
			if (socket.readyState === socket.OPEN) {
				socket.close(CloseCode.SERVER_ERROR, "agent unavailable");
			}
			finish();
		});
	});

	await done;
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
