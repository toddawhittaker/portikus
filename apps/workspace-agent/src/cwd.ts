/**
 * Telling the browser what each terminal's pane is doing (SPEC.md §9.7,
 * §9.3). tmux knows every pane's current path and whether a full-screen
 * program holds its screen, and it will list them all in one call, so the
 * agent runs one poll for the whole workspace and sends a frame to a
 * terminal's attachments when its answer changes.
 *
 * One poll for the agent rather than one per attachment: eight terminals with
 * four browsers each would otherwise be sixty-four tmux processes a second
 * for answers that are mostly the same.
 */
import type { WebSocket } from "@fastify/websocket";
import type { TerminalServerMessage } from "@portikus/contracts";
import { listPanes, type PaneState, type TmuxServer } from "./tmux.js";

/**
 * How often the panes are polled while one of them has a full-screen program
 * on it. The browser decides what the mouse wheel does from the answer, so
 * leaving and entering such a program should both be noticed quickly.
 */
const BUSY_POLL_MS = 250;

/** And how often otherwise, when only the working directory can change. */
const IDLE_POLL_MS = 500;

/** A short first poll so a reload sees the live pane quickly. */
const FIRST_POLL_MS = 250;

/** Called with the window's size for a live-help helper's attachment. */
type OnSize = (cols: number, rows: number) => void;

interface Watched {
	sockets: Set<WebSocket>;
	/** Helper attachments, which also get the window's size (SPEC.md §9.7). */
	helpers: Map<WebSocket, OnSize>;
	last: PaneState | null;
}

export interface PaneWatcher {
	/**
	 * Start sending this socket pane frames, current values first. A helper
	 * attachment passes `onSize` and also gets size frames.
	 */
	add: (terminalId: string, socket: WebSocket, onSize?: OnSize) => void;
	/** Stop sending this socket pane frames. */
	remove: (terminalId: string, socket: WebSocket) => void;
	/** How many sockets are being fed for one terminal. */
	size: (terminalId: string) => number;
	/** Tell a terminal's attachments its scrollback was erased, now. */
	clear: (terminalId: string) => void;
	/** Forget a terminal and everything attached to it. */
	drop: (terminalId: string) => void;
	stop: () => void;
}

function send(socket: WebSocket, message: TerminalServerMessage): void {
	if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
}

/** Tell one helper attachment the window's size. */
function sendSize(socket: WebSocket, onSize: OnSize, state: PaneState): void {
	if (state.cols < 1 || state.rows < 1) return;
	onSize(state.cols, state.rows);
	send(socket, { type: "size", cols: state.cols, rows: state.rows });
}

function sendAll(sockets: Iterable<WebSocket>, message: TerminalServerMessage): void {
	for (const socket of sockets) send(socket, message);
}

/** Send a terminal's attachments whatever changed since the last poll. */
function announceChanges(entry: Watched, state: PaneState): void {
	const last = entry.last;
	if (last === null || state.cols !== last.cols || state.rows !== last.rows) {
		for (const [socket, onSize] of entry.helpers) sendSize(socket, onSize, state);
	}
	if (state.path !== null && state.path !== last?.path) {
		sendAll(entry.sockets, { type: "cwd", path: state.path });
	}
	if (last === null || state.alternate !== last.alternate) {
		sendAll(entry.sockets, { type: "screen", alternate: state.alternate });
	}
	// tmux empties its history on `clear` but does not pass the
	// erase-scrollback on. The pane pipes usually say so first; this catches
	// a pane whose pipe a student replaced (SPEC.md §9.7).
	if (last !== null && last.history > 0 && state.history === 0) {
		sendAll(entry.sockets, { type: "clear" });
	}
}

/** What a new attachment would have heard from earlier polls. */
function catchUp(socket: WebSocket, onSize: OnSize | undefined, last: PaneState): void {
	if (last.path != null) send(socket, { type: "cwd", path: last.path });
	send(socket, { type: "screen", alternate: last.alternate });
	if (onSize) sendSize(socket, onSize, last);
}

/** One poll for the whole agent, shared by every attachment it serves. */
export function watchPanes(server: TmuxServer): PaneWatcher {
	const watched = new Map<string, Watched>();
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;

	function schedule(delay: number): void {
		if (stopped) return;
		timer = setTimeout(() => void poll(), delay);
	}

	/** Start polling when the first socket arrives, stop when the last leaves. */
	function ensureRunning(): void {
		if (stopped || timer !== undefined) return;
		schedule(FIRST_POLL_MS);
	}

	function stopIfIdle(): void {
		if (watched.size > 0) return;
		if (timer) clearTimeout(timer);
		timer = undefined;
	}

	async function poll(): Promise<void> {
		timer = undefined;
		if (stopped || watched.size === 0) return;
		let panes: Map<string, PaneState>;
		try {
			panes = await listPanes(server);
		} catch {
			// No tmux server, or it went away; the attachments close with it.
			schedule(IDLE_POLL_MS);
			return;
		}
		if (stopped) return;

		let anyAlternate = false;
		for (const [terminalId, entry] of watched) {
			const state = panes.get(terminalId);
			if (!state) continue;
			if (state.alternate) anyAlternate = true;
			announceChanges(entry, state);
			entry.last = state;
		}

		schedule(anyAlternate ? BUSY_POLL_MS : IDLE_POLL_MS);
	}

	return {
		add: (terminalId, socket, onSize) => {
			const entry = watched.get(terminalId) ?? {
				sockets: new Set(),
				helpers: new Map(),
				last: null,
			};
			entry.sockets.add(socket);
			if (onSize) entry.helpers.set(socket, onSize);
			watched.set(terminalId, entry);
			// A browser that arrives between polls should not have to wait for
			// the next one to learn where it is.
			if (entry.last) catchUp(socket, onSize, entry.last);
			ensureRunning();
		},
		remove: (terminalId, socket) => {
			const entry = watched.get(terminalId);
			if (!entry) return;
			entry.sockets.delete(socket);
			entry.helpers.delete(socket);
			if (entry.sockets.size === 0) watched.delete(terminalId);
			stopIfIdle();
		},
		size: (terminalId) => watched.get(terminalId)?.sockets.size ?? 0,
		clear: (terminalId) => {
			const entry = watched.get(terminalId);
			if (!entry) return;
			sendAll(entry.sockets, { type: "clear" });
			// The poll would otherwise send a second clear for the same erase,
			// wiping output printed since.
			if (entry.last) entry.last = { ...entry.last, history: 0 };
		},
		drop: (terminalId) => {
			watched.delete(terminalId);
			stopIfIdle();
		},
		stop: () => {
			stopped = true;
			watched.clear();
			if (timer) clearTimeout(timer);
			timer = undefined;
		},
	};
}
