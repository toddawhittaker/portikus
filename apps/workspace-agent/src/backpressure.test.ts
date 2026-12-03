import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	DRAIN_POLL_MS,
	HIGH_WATER_BYTES,
	holdWhileBackedUp,
	LOW_WATER_BYTES,
} from "./backpressure.js";

function source() {
	return { pause: vi.fn(), resume: vi.fn() };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("a socket at or under the high-water mark never pauses the source", () => {
	const src = source();
	expect(holdWhileBackedUp(src, [{ bufferedAmount: HIGH_WATER_BYTES }])).toBeNull();
	expect(src.pause).not.toHaveBeenCalled();
});

test("no sockets never pauses the source", () => {
	const src = source();
	expect(holdWhileBackedUp(src, [])).toBeNull();
	expect(src.pause).not.toHaveBeenCalled();
});

test("one backed-up socket pauses, and resume waits for every socket to drain", async () => {
	const src = source();
	const slow = { bufferedAmount: HIGH_WATER_BYTES + 1 };
	const other = { bufferedAmount: 0 };
	const hold = holdWhileBackedUp(src, new Set([slow, other]));
	expect(src.pause).toHaveBeenCalledOnce();
	expect(hold?.active).toBe(true);

	slow.bufferedAmount = LOW_WATER_BYTES;
	await vi.advanceTimersByTimeAsync(3 * DRAIN_POLL_MS);
	expect(src.resume).not.toHaveBeenCalled();

	slow.bufferedAmount = LOW_WATER_BYTES - 1;
	await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS);
	expect(src.resume).toHaveBeenCalledOnce();
	expect(hold?.active).toBe(false);

	await vi.advanceTimersByTimeAsync(3 * DRAIN_POLL_MS);
	expect(src.resume).toHaveBeenCalledOnce();
});

test("a live set of sockets is read again on every poll", async () => {
	const src = source();
	const sockets = new Set([{ bufferedAmount: HIGH_WATER_BYTES + 1 }]);
	holdWhileBackedUp(src, sockets);
	sockets.clear();
	await vi.advanceTimersByTimeAsync(DRAIN_POLL_MS);
	expect(src.resume).toHaveBeenCalledOnce();
});

test("release stops the poll without resuming", async () => {
	const src = source();
	const hold = holdWhileBackedUp(src, [{ bufferedAmount: HIGH_WATER_BYTES + 1 }]);
	hold?.release();
	expect(hold?.active).toBe(false);
	await vi.advanceTimersByTimeAsync(3 * DRAIN_POLL_MS);
	expect(src.resume).not.toHaveBeenCalled();
	expect(vi.getTimerCount()).toBe(0);
});
