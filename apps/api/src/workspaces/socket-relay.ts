import type { WebSocket } from "@fastify/websocket";
import { sessionGate } from "@portikus/auth";
import { CloseCode } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import WebSocketClient, { type RawData } from "ws";
import { loadOpenSession } from "../sessions/rotate.js";

/** How often an attached socket re-checks that its session still exists (SPEC.md §5.3). */
const SESSION_CHECK_INTERVAL_MS = 1000;

/**
 * How long a relay with `stillAllowed` stays open without one successful
 * check, so a failing or stalled database cannot outlast the 2 second close
 * SPEC.md §5.3 requires for a helper. Owners stay open (ADR 0088).
 */
const ACCESS_DEADLINE_MS = 2 * SESSION_CHECK_INTERVAL_MS;

/** Pause the agent socket once this much output is waiting on the browser socket. */
const HIGH_WATER_BYTES = 1024 * 1024;

/** Resume once the browser socket has drained back below this. */
const LOW_WATER_BYTES = 256 * 1024;

/** How often a paused pipe checks whether the browser socket has drained. */
const DRAIN_POLL_MS = 50;

/**
 * Frames a browser may queue before the agent socket is open, so a flood of
 * tiny frames is capped as well as their bytes (SPEC.md §24.1).
 */
const MAX_QUEUED_FRAMES = 256;

/** How long an agent socket may take to answer the upgrade. */
const AGENT_HANDSHAKE_TIMEOUT_MS = 5000;

/** Close codes a WebSocket peer is allowed to send on. */
function safeCloseCode(code: number): number {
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

/** What a pipe's hooks and owner may do to a running relay. */
export interface Relay {
	readonly upstream: WebSocketClient;
	/** True once the API has ended the browser socket. */
	readonly inputStopped: boolean;
	/** End the browser socket with our own code and reason, and tell the agent to stop. */
	endBrowser(code: number, reason: string): void;
}

interface CloseWords {
	code: number;
	reason: string;
}

export interface RelayOptions {
	db: Kysely<Database>;
	socket: WebSocket;
	url: string;
	authHeader: string;
	sessionToken: string | null;
	log: FastifyBaseLogger;
	/** The largest frame accepted from the agent, which is student-controlled (SPEC.md §24.1). */
	maxAgentFrameBytes: number;
	/** How long the agent may take to answer the upgrade; 5 s when not given. */
	handshakeTimeoutMs?: number;
	/** Bytes a browser may queue before the agent socket is open (SPEC.md §24.1). */
	maxQueuedBytes: number;
	/** The reason the browser hears when it queues too much. */
	queueFullReason: string;
	/** The reason the agent hears when the API ends the browser socket. */
	endedReason: string;
	/** The reason the agent hears when the browser closes, given the browser's own reason. */
	browserClosedReason: (browserReason: string) => string;
	/** Also re-check the session on browser input, at most once per interval (SPEC.md §5.3). */
	checkSessionOnInput: boolean;
	/**
	 * Checked after the session on each re-check; a close it returns ends the
	 * pipe, and so does no check succeeding for ACCESS_DEADLINE_MS.
	 */
	stillAllowed?: () => Promise<CloseWords | null>;
	/** The text to send the agent for a browser frame, or null to drop it. */
	browserFrame: (data: RawData, isBinary: boolean, relay: Relay) => string | null;
	/** What to send the browser for an agent frame, or null to send nothing. */
	agentFrame: (
		data: RawData,
		isBinary: boolean,
		relay: Relay,
	) => string | Buffer | null;
	/**
	 * The reason the browser hears when the agent closes. It gets the agent's
	 * own reason to compare against a fixed list; it must never return that
	 * text unchecked (SPEC.md §24.1).
	 */
	closeReason: (safeCode: number, agentReason: string) => string;
	/** Awaited before the browser hears the agent's close, so a last frame of ours goes first. */
	beforeBrowserClose?: () => Promise<void>;
	/** Whether to answer a refused upgrade here; otherwise ws reports it as an error. */
	answersRefusedUpgrade: boolean;
	/** What the browser hears when a refused upgrade was a 404; none means a plain failure. */
	missingRoute?: CloseWords;
	/** What the browser hears when the agent sends a frame over the cap; none means a plain failure. */
	oversizedFrame?: CloseWords;
	/** The log message for an agent socket error, and the fields it carries. */
	failureMessage: string;
	logFields: Record<string, unknown>;
	/** Runs once when the relay ends, before `done` resolves. */
	onFinish?: () => void;
}

/**
 * Relay frames between one browser socket and one agent socket: hold early
 * browser frames up to a cap, apply backpressure both ways, re-check the
 * session, and close each side with our own words when the other ends
 * (SPEC.md §9.7, §13.6, §24.1). The hooks decide what each frame becomes.
 */
export function startRelay(options: RelayOptions): Relay & { done: Promise<void> } {
	const { db, socket, sessionToken, log } = options;

	const upstream = new WebSocketClient(options.url, {
		headers: { authorization: options.authHeader },
		handshakeTimeout: options.handshakeTimeoutMs ?? AGENT_HANDSHAKE_TIMEOUT_MS,
		maxPayload: options.maxAgentFrameBytes,
	});

	// Frames can arrive before the agent socket finishes connecting.
	const queued: string[] = [];
	let queuedBytes = 0;
	let closed = false;
	let refused = false;
	let lastSessionCheck = performance.now();
	// When the last check that succeeded finished.
	let lastGoodCheck = lastSessionCheck;
	// When each check still running began. A helper's check that never settles
	// is not joined by another. An owner's is joined by one more once it is
	// older than the deadline, so a hung query cannot hide a revocation and a
	// slow database sees at most two checks per terminal.
	const checksInFlight: number[] = [];
	// Set once the API ends the browser socket. ws keeps delivering frames
	// for up to 30 seconds while it waits for the peer's close, so nothing
	// after this point may reach the agent (SPEC.md §24.1).
	let inputStopped = false;

	const backpressure = pipeBackpressure(socket, upstream);
	// The reverse direction: an agent that stops reading must stop the API
	// reading the browser (SPEC.md §24.1).
	const inbound = pipeBackpressure(upstream, socket);

	function closeUpstream(code: number, reason: string): void {
		if (
			upstream.readyState === WebSocketClient.OPEN ||
			upstream.readyState === WebSocketClient.CONNECTING
		) {
			upstream.close(code, reason);
		}
	}

	// close(), not terminate(), so the web client still hears the code.
	function endBrowser(code: number, reason: string): void {
		inputStopped = true;
		queued.length = 0;
		closeUpstream(1000, options.endedReason);
		socket.close(code, reason);
	}

	const relay = {
		upstream,
		get inputStopped() {
			return inputStopped;
		},
		endBrowser,
	};

	async function checkSession(): Promise<void> {
		const started = performance.now();
		if (checksInFlight.length > 0) {
			const oldOwnerCheck =
				options.stillAllowed === undefined &&
				checksInFlight.length === 1 &&
				started - (checksInFlight[0] ?? started) >= ACCESS_DEADLINE_MS;
			if (!oldOwnerCheck) return;
		}
		checksInFlight.push(started);
		lastSessionCheck = started;
		let refusal: CloseWords | null;
		try {
			const user = sessionToken ? await loadOpenSession(db, sessionToken) : null;
			if (!user || sessionGate(user)) {
				refusal = { code: CloseCode.SESSION_ENDED, reason: "session revoked" };
			} else {
				refusal = options.stillAllowed ? await options.stillAllowed() : null;
			}
		} catch {
			return;
		} finally {
			checksInFlight.splice(checksInFlight.indexOf(started), 1);
		}
		lastGoodCheck = performance.now();
		// A late answer after the relay ended changes nothing.
		if (refusal && !inputStopped) endBrowser(refusal.code, refusal.reason);
	}

	/** True, after ending the relay, once a helper's access has gone unconfirmed too long. */
	function deadlinePassed(): boolean {
		if (!options.stillAllowed) return false;
		if (performance.now() - lastGoodCheck < ACCESS_DEADLINE_MS) return false;
		if (!inputStopped) endBrowser(CloseCode.SERVER_ERROR, "access cannot be checked");
		return true;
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
		if (queuedBytes > options.maxQueuedBytes || queued.length >= MAX_QUEUED_FRAMES) {
			endBrowser(1009, options.queueFullReason);
			return;
		}
		queued.push(text);
	}

	const sessionTimer = setInterval(() => {
		if (!deadlinePassed()) void checkSession();
	}, SESSION_CHECK_INTERVAL_MS);

	const done = new Promise<void>((resolve) => {
		function finish(): void {
			if (closed) return;
			closed = true;
			options.onFinish?.();
			clearInterval(sessionTimer);
			backpressure.cancel();
			inbound.cancel();
			resolve();
		}

		socket.on("message", (data: RawData, isBinary: boolean) => {
			if (inputStopped || deadlinePassed()) return;
			// Revocation must take effect at once, but one check a second is
			// enough for a stream of keystrokes (SPEC.md §5.3).
			if (
				options.checkSessionOnInput &&
				performance.now() - lastSessionCheck >= SESSION_CHECK_INTERVAL_MS
			) {
				void checkSession();
			}
			const text = options.browserFrame(data, isBinary, relay);
			if (text !== null) sendToAgent(text);
		});

		socket.on("close", (code: number, reason: Buffer) => {
			closeUpstream(
				safeCloseCode(code),
				options.browserClosedReason(reason.toString()),
			);
			finish();
		});

		socket.on("error", () => finish());

		upstream.on("open", () => {
			for (const frame of queued.splice(0)) upstream.send(frame);
			queuedBytes = 0;
			inbound.apply();
		});

		upstream.on("message", (data: RawData, isBinary: boolean) => {
			if (socket.readyState !== socket.OPEN) return;
			const frame = options.agentFrame(data, isBinary, relay);
			if (frame === null) return;
			socket.send(frame, { binary: typeof frame !== "string" });
			backpressure.apply();
		});

		// Handling this event leaves the handshake open, so it is aborted here.
		if (options.answersRefusedUpgrade) {
			upstream.on("unexpected-response", (request, response) => {
				refused = true;
				const route = response.statusCode === 404 ? options.missingRoute : undefined;
				if (socket.readyState === socket.OPEN) {
					if (route) socket.close(route.code, route.reason);
					else socket.close(CloseCode.SERVER_ERROR, "agent unavailable");
				}
				if (!route) {
					log.error(
						{ ...options.logFields, status: response.statusCode },
						options.failureMessage,
					);
				}
				request.destroy();
				finish();
			});
		}

		// The agent's reason bytes are never relayed; the browser gets our own
		// words for the close (SPEC.md §24.1).
		upstream.on("close", (code: number, reason: Buffer) => {
			function closeBrowser(): void {
				if (socket.readyState === socket.OPEN) {
					const safe = safeCloseCode(code);
					socket.close(safe, options.closeReason(safe, reason.toString()));
				}
				finish();
			}
			const wait = options.beforeBrowserClose?.();
			if (wait) void wait.then(closeBrowser);
			else closeBrowser();
		});

		upstream.on("error", (error: Error) => {
			// A refused upgrade or the browser closing first is the normal path.
			// Never the error itself: it can hold the agent's raw bytes.
			const line = { failure: agentSocketFailure(error), ...options.logFields };
			if (closed || refused || inputStopped) log.info(line, options.failureMessage);
			else log.error(line, options.failureMessage);
			if (socket.readyState === socket.OPEN) {
				const { oversizedFrame } = options;
				const tooBig =
					(error as { code?: string }).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH";
				if (oversizedFrame && tooBig) {
					socket.close(oversizedFrame.code, oversizedFrame.reason);
				} else {
					socket.close(CloseCode.SERVER_ERROR, "agent unavailable");
				}
			}
			finish();
		});
	});

	return Object.assign(relay, { done });
}
