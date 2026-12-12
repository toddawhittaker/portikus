import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startTicker } from "./ticker.js";

/** A tick that stays running until the test releases it. */
function heldTick() {
	let runs = 0;
	let release: () => void = () => {};
	const tick = () => {
		runs += 1;
		return new Promise<void>((resolve) => {
			release = resolve;
		});
	};
	return { tick, runs: () => runs, release: () => release() };
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(() => {
	vi.useRealTimers();
});

test("runs on each interval, and once now only when asked", async () => {
	const later = vi.fn(async () => {});
	const now = vi.fn(async () => {});
	const stopLater = startTicker(later, 1000, { runNow: false });
	const stopNow = startTicker(now, 1000, { runNow: true });
	expect(later).toHaveBeenCalledTimes(0);
	expect(now).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(999);
	expect(later).toHaveBeenCalledTimes(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(later).toHaveBeenCalledTimes(1);
	expect(now).toHaveBeenCalledTimes(2);
	await stopLater();
	await stopNow();
});

test("never starts a tick while the last one runs", async () => {
	const held = heldTick();
	const stop = startTicker(held.tick, 1000, { runNow: true });
	await vi.advanceTimersByTimeAsync(5000);
	expect(held.runs()).toBe(1);
	held.release();
	await vi.advanceTimersByTimeAsync(1000);
	expect(held.runs()).toBe(2);
	held.release();
	await stop();
});

test("stop waits for a running tick and runs no more", async () => {
	const held = heldTick();
	const stop = startTicker(held.tick, 1000, { runNow: true });
	let stopped = false;
	const stopping = stop().then(() => {
		stopped = true;
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(stopped).toBe(false);
	held.release();
	await stopping;
	expect(stopped).toBe(true);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(held.runs()).toBe(1);
});

test("stop with no tick running resolves at once", async () => {
	const stop = startTicker(async () => {}, 1000, { runNow: false });
	await expect(stop()).resolves.toBeUndefined();
});

test("the timer does not keep the process alive", async () => {
	vi.useRealTimers();
	const unref = vi.fn();
	vi.spyOn(globalThis, "setInterval").mockReturnValue({ unref } as never);
	vi.spyOn(globalThis, "clearInterval").mockImplementation(() => {});
	try {
		const stop = startTicker(async () => {}, 1000, { runNow: false });
		expect(unref).toHaveBeenCalledTimes(1);
		await stop();
	} finally {
		vi.restoreAllMocks();
	}
});
