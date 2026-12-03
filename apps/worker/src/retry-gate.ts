/**
 * The retry rule the worker's sync loops share. A value whose apply failed
 * rests for a while before it is tried again, so a broken controller is not
 * hammered, and its failure is audited once, however often it repeats. A
 * different value is tried and audited at once.
 */
export interface RetryGate<V> {
	/** True while `value` is resting after a failure for `key`: skip the call. */
	isResting(key: string, value: V): boolean;
	/** Record a failed apply. True when this value had not already failed for `key`, so the caller audits it. */
	recordFailure(key: string, value: V): boolean;
	/** Forget `key`: its value was applied, or is already what it should be. */
	clear(key: string): void;
}

export interface RetryGateOptions {
	now: () => Date;
	/** How long a failed value rests. Zero (the default) means it is tried again on the next tick. */
	restSeconds?: number;
}

export function createRetryGate<V>(options: RetryGateOptions): RetryGate<V> {
	const restMs = (options.restSeconds ?? 0) * 1000;
	const failures = new Map<string, { value: V; at: number }>();

	return {
		isResting(key, value) {
			const failed = failures.get(key);
			return (
				failed !== undefined &&
				failed.value === value &&
				options.now().getTime() - failed.at < restMs
			);
		},
		recordFailure(key, value) {
			const previous = failures.get(key);
			const first = previous === undefined || previous.value !== value;
			failures.set(key, { value, at: options.now().getTime() });
			return first;
		},
		clear(key) {
			failures.delete(key);
		},
	};
}
