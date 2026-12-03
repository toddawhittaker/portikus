import { expect, test } from "vitest";
import { createRetryGate } from "./retry-gate.js";

function build(restSeconds?: number) {
	let t = 0;
	const gate = createRetryGate<string | null>({ now: () => new Date(t), restSeconds });
	return {
		gate,
		advance: (ms: number) => {
			t += ms;
		},
	};
}

test("a failed value rests for the window, then is tried again", () => {
	const { gate, advance } = build(10);
	expect(gate.isResting("a", "x")).toBe(false);
	gate.recordFailure("a", "x");
	advance(9_999);
	expect(gate.isResting("a", "x")).toBe(true);
	advance(1);
	expect(gate.isResting("a", "x")).toBe(false);
});

test("a different value or key is not resting", () => {
	const { gate } = build(10);
	gate.recordFailure("a", "x");
	expect(gate.isResting("a", "y")).toBe(false);
	expect(gate.isResting("b", "x")).toBe(false);
});

test("a failure is first only for a value that has not already failed", () => {
	const { gate, advance } = build(10);
	expect(gate.recordFailure("a", "x")).toBe(true);
	advance(20_000);
	expect(gate.recordFailure("a", "x")).toBe(false);
	expect(gate.recordFailure("a", "y")).toBe(true);
	expect(gate.recordFailure("a", "x")).toBe(true);
});

test("a null value counts as a value", () => {
	const { gate } = build();
	expect(gate.recordFailure("a", null)).toBe(true);
	expect(gate.recordFailure("a", null)).toBe(false);
});

test("clear forgets the failure", () => {
	const { gate } = build(10);
	gate.recordFailure("a", "x");
	gate.clear("a");
	expect(gate.isResting("a", "x")).toBe(false);
	expect(gate.recordFailure("a", "x")).toBe(true);
});

test("with no rest window a value is never resting", () => {
	const { gate } = build();
	gate.recordFailure("a", "x");
	expect(gate.isResting("a", "x")).toBe(false);
});
