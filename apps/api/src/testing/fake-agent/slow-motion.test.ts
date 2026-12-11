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

const held = (key: string) => holdIfMarked(`https://example.com/held-${key}.git`);

test("a held value waits until its key is released, and each release lets one go", async () => {
	const key = randomUUID();
	const first = held(key);
	const second = held(key);
	expect(await stateOf(first)).toBe("waiting");

	releaseHeld(randomUUID());
	expect(await stateOf(first)).toBe("waiting");

	releaseHeld(key);
	expect(await stateOf(first)).toBe("done");
	expect(await stateOf(second)).toBe("waiting");
	releaseHeld(key);
	expect(await stateOf(second)).toBe("done");
});

test("a release that comes before the operation lets the next one go, and only that one", async () => {
	const key = randomUUID();
	releaseHeld(key);
	expect(await stateOf(held(key))).toBe("done");
	const later = held(key);
	expect(await stateOf(later)).toBe("waiting");
	releaseHeld(key);
	expect(await stateOf(later)).toBe("done");
});

test("a value with no held marker goes at once", async () => {
	expect(await stateOf(holdIfMarked("https://example.com/slow-motion.git"))).toBe(
		"done",
	);
	expect(await stateOf(holdIfMarked(undefined))).toBe("done");
});
