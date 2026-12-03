/** Pause the source once this much output is waiting on a socket (SPEC.md §9.7). */
export const HIGH_WATER_BYTES = 1024 * 1024;

/** Resume once every socket has drained back below this (SPEC.md §9.7). */
export const LOW_WATER_BYTES = 256 * 1024;

/** How often a paused source checks whether its sockets have drained. */
export const DRAIN_POLL_MS = 50;

/** Something that produces output and can be told to stop for a while. */
export interface Pausable {
	pause(): void;
	resume(): void;
}

/** A socket whose unsent output is counted. */
export interface Buffering {
	readonly bufferedAmount: number;
}

/** A pause in force. */
export interface Hold {
	/** False once the sockets drained and the source resumed, or after `release`. */
	readonly active: boolean;
	/** Stop watching without resuming, for a source that is closing. */
	release(): void;
}

/**
 * Stop reading `source` while any of `sockets` is backed up, so a runaway
 * process cannot fill the agent's memory, and resume it once all of them
 * have drained (SPEC.md §9.7). `sockets` is read again on every poll, so a
 * live set of watchers can be passed as it is. Returns null when nothing is
 * backed up and the source keeps running.
 */
export function holdWhileBackedUp(
	source: Pausable,
	sockets: Iterable<Buffering>,
): Hold | null {
	if (![...sockets].some((socket) => socket.bufferedAmount > HIGH_WATER_BYTES)) {
		return null;
	}
	source.pause();
	let timer: NodeJS.Timeout | null = setInterval(() => {
		if ([...sockets].some((socket) => socket.bufferedAmount >= LOW_WATER_BYTES)) return;
		hold.release();
		source.resume();
	}, DRAIN_POLL_MS);
	const hold: Hold = {
		get active() {
			return timer !== null;
		},
		release() {
			if (timer) clearInterval(timer);
			timer = null;
		},
	};
	return hold;
}
