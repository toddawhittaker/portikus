import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { holdIfMarked, releaseHeld } from "./slow-motion.js";

/** Settles to "done" if `promise` has finished by the next macrotask, else "waiting". */
async function stateOf(promise: Promise<void>): Promise<"done" | "waiting"> {
	const pending = Symbol();
	const next = new Promise<typeof pending>((resolve) =>
		setTimeout(() => resolve(pending), 20),
	);
	return (await Promise.race([promise.then(() => "done" as const), next])) === pending
		? "waiting"
		: "done";
}

test("a held url waits until its key is released, and every waiter goes then", async () => {
	const key = randomUUID();
	const first = holdIfMarked(`https://example.com/held-${key}.git`);
	const second = holdIfMarked(`https://example.com/held-${key}.git`);
	expect(await stateOf(first)).toBe("waiting");

	releaseHeld(randomUUID());
	expect(await stateOf(first)).toBe("waiting");

	releaseHeld(key);
	expect(await stateOf(first)).toBe("done");
	expect(await stateOf(second)).toBe("done");
});

test("a key released before anything waits on it does not wait", async () => {
	const key = randomUUID();
	releaseHeld(key);
	expect(await stateOf(holdIfMarked(`https://example.com/held-${key}.git`))).toBe(
		"done",
	);
});

test("a url with no held marker goes at once", async () => {
	expect(await stateOf(holdIfMarked("https://example.com/slow-motion.git"))).toBe(
		"done",
	);
	expect(await stateOf(holdIfMarked(undefined))).toBe("done");
});
