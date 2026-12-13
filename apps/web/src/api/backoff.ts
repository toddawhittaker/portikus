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
