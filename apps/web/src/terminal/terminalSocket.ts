import { CloseCode } from "@portikus/contracts";
import { backoff } from "../api/backoff.js";
import { sessionEnded } from "../api/sessionEnded.js";
import { wsUrl } from "../api/ws.js";
import { decodeTerminalFrame, type TerminalGoneReason } from "./terminalFrames.js";

export const RECONNECT_MS = 3_000;
export const MAX_RECONNECT_MS = 60_000;
/** Give up after this many consecutive failed connection attempts. */
export const MAX_RECONNECT_ATTEMPTS = 5;
/**
 * Close codes that will not get better by retrying: a policy refusal, a frame
 * that was too large, and a server error.
 */
export const FATAL_CLOSE_CODES = new Set<number>([
	CloseCode.POLICY,
	1009,
	CloseCode.SERVER_ERROR,
]);

/**
 * Input typed while the socket connects is sent as one frame when it opens,
 * and that frame is kept to this many UTF-8 bytes of JSON; the input that
 * would pass it, and all after it, is dropped (SPEC.md §9.6). The API holds
 * at most 64 KiB and 256 frames of input until it reaches the agent, and
 * closes the terminal past that (SPEC.md §24.1), so half of it is left for
 * what is typed after this socket opens.
 */
export const QUEUED_INPUT_MAX_FRAME_BYTES = 32 * 1024;

type TerminalGoneFrame = { reason: TerminalGoneReason; at?: string };

/** What the pane does with each event on its terminal socket (SPEC.md §9.7). */
export interface TerminalSocketEvents {
	/** The size to put in the connect URL, read at each attempt. */
	size: () => { cols: number; rows: number };
	onOpen: () => void;
	/** The socket closed, for whatever reason. */
	onClose: () => void;
	/** A retry is scheduled. */
	onReconnecting: () => void;
	/** Retrying stopped for good. */
	onLost: () => void;
	/** The user has too many terminal sockets open; nothing was retried (SPEC.md §24.13). */
	onTooMany: () => void;
	onOutput: (bytes: Uint8Array) => void;
	/** The first output on this socket: the pane should say its size again. */
	onFirstOutput: () => void;
	/** The shell exited. The socket is already stopped. */
	onExit: () => void;
	/** The session went with a terminals restart. The socket is already stopped. */
	onGone: (frame: TerminalGoneFrame) => void;
	/** An error frame with no reason; the socket stays up. */
	onError: (code: string) => void;
	onCwd: (path: string) => void;
	onScreen: (alternate: boolean) => void;
	onClear: () => void;
	onAgent: (build: string) => void;
	/** The student's pane size, sent to live help attachments only (ADR 0063). */
	onSize?: (cols: number, rows: number) => void;
	/**
	 * Return true to take a close code yourself: the socket stops without
	 * retrying. Live help uses it for its own close codes (ADR 0063).
	 */
	onCloseCode?: (code: number) => boolean;
}

export interface TerminalSocket {
	/** Send a frame now. While the socket connects, input is queued and other frames dropped. */
	send: (message: unknown) => void;
	/** Close the socket and never reconnect. */
	stop: () => void;
}

/**
 * Connects one terminal's socket at `path`, with the size added as its query,
 * and reconnects it with a doubling backoff, up to five attempts in a row. A
 * 4401 close hands over to `sessionEnded()`. Input sent while it connects
 * or waits to retry goes out when it opens, and is dropped if it stops.
 */
export function openTerminalSocket(
	path: string,
	events: TerminalSocketEvents,
): TerminalSocket {
	let stopped = false;
	let socket: WebSocket | null = null;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const wait = backoff(RECONNECT_MS, MAX_RECONNECT_MS);
	let attempts = 0;
	let queued = "";
	let queueFull = false;
	const encoder = new TextEncoder();
	const frameBytes = (data: string) => encoder.encode(inputFrame(data)).length;

	function queueInput(data: string) {
		if (queueFull) return;
		const next = queued + data;
		if (frameBytes(next) > QUEUED_INPUT_MAX_FRAME_BYTES) {
			// Later, shorter input must not land after a gap in what was typed.
			queueFull = true;
			return;
		}
		queued = next;
	}

	function dropQueue() {
		queued = "";
		queueFull = false;
	}

	/** Stop for good: nothing queued can be sent any more. */
	function halt() {
		stopped = true;
		dropQueue();
	}

	function giveUp() {
		halt();
		events.onLost();
	}

	function connect() {
		if (stopped) return;
		let outputSeen = false;
		const { cols, rows } = events.size();
		const next = new WebSocket(wsUrl(`${path}?cols=${cols}&rows=${rows}`));
		next.binaryType = "arraybuffer";
		socket = next;

		next.onopen = () => {
			wait.reset();
			attempts = 0;
			if (queued !== "") next.send(inputFrame(queued));
			dropQueue();
			events.onOpen();
		};

		next.onmessage = (event: MessageEvent) => {
			const frame = decodeTerminalFrame(event.data);
			switch (frame.kind) {
				case "output":
					events.onOutput(frame.bytes);
					if (!outputSeen) {
						outputSeen = true;
						events.onFirstOutput();
					}
					return;
				case "exit":
					halt();
					events.onExit();
					next.close();
					return;
				case "error":
					if (!frame.reason) {
						events.onError(frame.code);
						return;
					}
					halt();
					events.onGone({ reason: frame.reason, at: frame.at });
					next.close();
					return;
				case "cwd":
					events.onCwd(frame.path);
					return;
				case "screen":
					events.onScreen(frame.alternate);
					return;
				case "clear":
					events.onClear();
					return;
				case "agent":
					events.onAgent(frame.build);
					return;
				case "size":
					events.onSize?.(frame.cols, frame.rows);
					return;
			}
		};

		next.onclose = (event: CloseEvent) => {
			events.onClose();
			if (stopped) return;
			if (event.code === CloseCode.SESSION_ENDED) {
				halt();
				sessionEnded();
				return;
			}
			if (events.onCloseCode?.(event.code)) {
				halt();
				return;
			}
			if (event.code === CloseCode.TOO_MANY_SOCKETS) {
				// Retrying would only be refused again until another socket closes.
				halt();
				events.onTooMany();
				return;
			}
			if (FATAL_CLOSE_CODES.has(event.code)) {
				giveUp();
				return;
			}
			attempts++;
			if (attempts >= MAX_RECONNECT_ATTEMPTS) {
				giveUp();
				return;
			}
			events.onReconnecting();
			retry = setTimeout(connect, wait.next());
		};
	}

	connect();

	return {
		send(message) {
			if (socket && socket.readyState === WebSocket.OPEN) {
				socket.send(JSON.stringify(message));
			} else if (!stopped && isInput(message)) {
				queueInput(message.data);
			}
		},
		stop() {
			halt();
			if (retry !== undefined) clearTimeout(retry);
			// A browser delivers this close late, after a pane's next socket may have opened.
			if (socket) socket.onclose = null;
			socket?.close();
		},
	};
}

function inputFrame(data: string): string {
	return JSON.stringify({ type: "input", data });
}

function isInput(message: unknown): message is { type: "input"; data: string } {
	if (typeof message !== "object" || message === null) return false;
	const frame = message as { type?: unknown; data?: unknown };
	return frame.type === "input" && typeof frame.data === "string";
}
