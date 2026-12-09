import { CloseCode } from "@portikus/contracts";

/** The shortest gap between two status sends on one socket. */
const STATUS_SEND_INTERVAL_MS = 250;

/**
 * Hold sends back once this much is waiting on the socket, the same mark the
 * terminal pipe pauses at (terminal-pipe.ts, `pipeBackpressure`).
 */
export const STATUS_HIGH_WATER_BYTES = 1024 * 1024;

/** A socket that stays above the mark this long with news waiting is closed. */
const STATUS_BEHIND_CLOSE_MS = 5000;

/** The part of a browser socket the sender needs; tests pass a stand-in. */
export interface StatusSocket {
	readonly readyState: number;
	readonly OPEN: number;
	readonly bufferedAmount: number;
	send(data: string): void;
	close(code: number, reason: string): void;
}

export interface StatusSender {
	/**
	 * Queue the newest message of one kind ("workspace", "listening", a
	 * project's layout). `build` runs only when the message is sent, so a
	 * message replaced before its turn costs nothing.
	 */
	push(kind: string, build: () => string): void;
	/** Drop anything waiting; called when the socket closes. */
	stop(): void;
}

/**
 * Every status push from the API to one browser socket goes through this,
 * so a workspace agent that floods updates cannot make the API buffer without
 * limit for a socket that never reads (SPEC.md §24.2). Per socket it keeps
 * only the newest waiting message of each kind, sends at most once per
 * window, drops a message equal to the last one sent of its kind, holds back
 * while more than the high-water mark is buffered, and closes a socket that
 * stays behind.
 */
export function createStatusSender(
	socket: StatusSocket,
	limits: { intervalMs: number; highWater: number; behindCloseMs: number } = {
		intervalMs: STATUS_SEND_INTERVAL_MS,
		highWater: STATUS_HIGH_WATER_BYTES,
		behindCloseMs: STATUS_BEHIND_CLOSE_MS,
	},
): StatusSender {
	const lastSent = new Map<string, string>();
	const waiting = new Map<string, () => string>();
	let window: NodeJS.Timeout | null = null;
	let behindSince: number | null = null;
	let stopped = false;

	function stop(): void {
		stopped = true;
		waiting.clear();
		if (window) clearTimeout(window);
		window = null;
	}

	/** Still backed up: the socket is closed once it has been so too long. */
	function fallBehind(): void {
		const now = Date.now();
		behindSince ??= now;
		if (now - behindSince < limits.behindCloseMs) return;
		stop();
		socket.close(CloseCode.POLICY, "status updates fell behind");
	}

	function flush(): void {
		for (const [kind, build] of waiting) {
			if (socket.bufferedAmount > limits.highWater) {
				fallBehind();
				return;
			}
			waiting.delete(kind);
			const text = build();
			if (lastSent.get(kind) === text) continue;
			lastSent.set(kind, text);
			socket.send(text);
		}
		behindSince = null;
	}

	function openWindow(): void {
		if (stopped) return;
		if (socket.readyState !== socket.OPEN) {
			stop();
			return;
		}
		flush();
		if (stopped) return;
		window = setTimeout(() => {
			window = null;
			if (waiting.size > 0) openWindow();
		}, limits.intervalMs);
		window.unref?.();
	}

	return {
		push(kind, build) {
			if (stopped) return;
			waiting.set(kind, build);
			if (!window) openWindow();
		},
		stop,
	};
}
