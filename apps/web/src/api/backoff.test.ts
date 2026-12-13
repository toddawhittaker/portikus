import { expect, test } from "vitest";
import { backoff, FIRST_RETRY_MS, HEALTHY_MS, MAX_RETRY_MS } from "./backoff.js";

test("each wait doubles the last, up to the cap, and reset starts over", () => {
	const wait = backoff(1_000, 5_000);
	expect([wait.next(), wait.next(), wait.next(), wait.next(), wait.next()]).toEqual([
		1_000, 2_000, 4_000, 5_000, 5_000,
	]);
	wait.reset();
	expect(wait.next()).toBe(1_000);
});

test("the project sockets wait 1 s doubling to 15 s, and a socket healthy for 5 s starts over", () => {
	const wait = backoff(FIRST_RETRY_MS, MAX_RETRY_MS);
	expect(Array.from({ length: 6 }, () => wait.next())).toEqual([
		1_000, 2_000, 4_000, 8_000, 15_000, 15_000,
	]);
	expect(HEALTHY_MS).toBe(5_000);
});
