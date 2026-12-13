/**
 * A socket's reconnect wait: `next` gives the wait for this try and doubles
 * the one after it, up to `maxMs`; `reset` starts over from `firstMs`.
 */
export interface Backoff {
	next: () => number;
	reset: () => void;
}

export function backoff(firstMs: number, maxMs: number): Backoff {
	let current = firstMs;
	return {
		next() {
			const wait = current;
			current = Math.min(current * 2, maxMs);
			return wait;
		},
		reset() {
			current = firstMs;
		},
	};
}

/**
 * The wait for a long-lived project socket (file events, language servers):
 * 1 s doubling to 15 s, started over by a socket that lived `HEALTHY_MS`.
 */
export const FIRST_RETRY_MS = 1000;
export const MAX_RETRY_MS = 15_000;
export const HEALTHY_MS = 5_000;
