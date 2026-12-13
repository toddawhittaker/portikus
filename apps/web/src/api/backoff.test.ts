import { expect, test } from "vitest";
import { backoff } from "./backoff.js";

test("each wait doubles the last, up to the cap, and reset starts over", () => {
	const wait = backoff(1_000, 5_000);
	expect([wait.next(), wait.next(), wait.next(), wait.next(), wait.next()]).toEqual([
		1_000, 2_000, 4_000, 5_000, 5_000,
	]);
	wait.reset();
	expect(wait.next()).toBe(1_000);
});
