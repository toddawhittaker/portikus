/**
 * One chat tab's socket at `/workspaces/:id/terminals/:tid/chat` (SPEC.md
 * §10.8). It reconnects the way a terminal's socket does; each new socket
 * starts with a snapshot, so nothing is replayed by hand.
 */
import { type ChatClientMessage, CloseCode } from "@portikus/contracts";
import { backoff } from "../api/backoff.js";
import { sessionEnded } from "../api/sessionEnded.js";
import { wsUrl } from "../api/ws.js";
import {
	FATAL_CLOSE_CODES,
	MAX_RECONNECT_ATTEMPTS,
	MAX_RECONNECT_MS,
	RECONNECT_MS,
} from "../terminal/terminalSocket.js";

export interface ChatSocketEvents {
	onOpen: () => void;
	onFrame: (data: unknown) => void;
	onReconnecting: () => void;
	/** Retrying stopped for good. */
	onLost: () => void;
	onTooMany: () => void;
	/** The tab is not a chat or no longer exists. */
	onNotFound: () => void;
}

export interface ChatSocket {
	/** False when the socket is not open, so nothing was sent. */
	send: (message: ChatClientMessage) => boolean;
	/** Close the socket and never reconnect. */
	stop: () => void;
	/**
	 * The chat's host is about to be replaced (an agent swap, SPEC.md §10.8):
	 * until a new socket brings its first frame, or for a minute, a drop
	 * retries from `RESTART_RECONNECT_MS`, however often, and a missing chat or
	 * an agent that did not answer in time is retried too.
	 */
	expectRestart: () => void;
	/** The swap was refused, so the host stays: retrying is as usual again. */
	endRestart: () => void;
}

/**
 * The first wait after a host is replaced. The workspace agent holds the
 * attach until the new host listens, so a ready host costs only this.
 */
const RESTART_RECONNECT_MS = 250;

/** A swap the host never takes up is taken back after a minute (SPEC.md §10.8). */
const RESTART_WINDOW_MS = 60_000;

export function chatSocketPath(workspaceId: string, terminalId: string): string {
	return `/workspaces/${workspaceId}/terminals/${terminalId}/chat`;
}

export function openChatSocket(path: string, events: ChatSocketEvents): ChatSocket {
	let stopped = false;
	let socket: WebSocket | null = null;
	let retry: ReturnType<typeof setTimeout> | undefined;
	const wait = backoff(RECONNECT_MS, MAX_RECONNECT_MS);
	let attempts = 0;
	const restartWait = backoff(RESTART_RECONNECT_MS, MAX_RECONNECT_MS);
	let restartUntil = 0;
	// Sockets made so far, and how many there were when a restart was expected.
	let made = 0;
	let madeBeforeRestart = 0;

	function connect() {
		if (stopped) return;
		const next = new WebSocket(wsUrl(path));
		socket = next;
		const number = ++made;
		next.onopen = () => {
			wait.reset();
			attempts = 0;
			events.onOpen();
		};
		next.onmessage = (event: MessageEvent) => {
			// The API accepts before the agent answers, so only a frame means the
			// new host is there; the old host's last frames do not.
			if (number > madeBeforeRestart) restartUntil = 0;
			events.onFrame(event.data);
		};
		next.onclose = (event: CloseEvent) => {
			if (stopped) return;
			if (event.code === CloseCode.SESSION_ENDED) {
				stopped = true;
				sessionEnded();
				return;
			}
			if (Date.now() < restartUntil) {
				const fatal =
					FATAL_CLOSE_CODES.has(event.code) && event.code !== CloseCode.SERVER_ERROR;
				if (event.code !== CloseCode.TOO_MANY_SOCKETS && !fatal) {
					events.onReconnecting();
					retry = setTimeout(connect, restartWait.next());
					return;
				}
			}
			if (event.code === CloseCode.NOT_FOUND) {
				stopped = true;
				events.onNotFound();
				return;
			}
			if (event.code === CloseCode.TOO_MANY_SOCKETS) {
				stopped = true;
				events.onTooMany();
				return;
			}
			attempts++;
			if (FATAL_CLOSE_CODES.has(event.code) || attempts >= MAX_RECONNECT_ATTEMPTS) {
				stopped = true;
				events.onLost();
				return;
			}
			events.onReconnecting();
			retry = setTimeout(connect, wait.next());
		};
	}

	connect();

	return {
		send(message) {
			if (!socket || socket.readyState !== WebSocket.OPEN) return false;
			socket.send(JSON.stringify(message));
			return true;
		},
		stop() {
			stopped = true;
			if (retry !== undefined) clearTimeout(retry);
			socket?.close();
		},
		expectRestart() {
			restartUntil = Date.now() + RESTART_WINDOW_MS;
			madeBeforeRestart = made;
			restartWait.reset();
		},
		endRestart() {
			restartUntil = 0;
		},
	};
}
