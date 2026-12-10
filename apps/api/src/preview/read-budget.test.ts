import { expect, test } from "vitest";
import { AGENT_BYTE_RATE, AGENT_FRAME_RATE, ReadBudget } from "./read-budget.js";

test("the frame burst is free, then frames come at the sustained rate", () => {
	let now = 0;
	const budget = new ReadBudget(() => now);
	for (let n = 0; n < AGENT_FRAME_RATE.burst; n += 1) expect(budget.take(10)).toBe(0);
	const wait = budget.take(10);
	expect(wait).toBe(1000 / AGENT_FRAME_RATE.perSecond);
	now += wait;
	expect(budget.take(10)).toBe(0);
	expect(budget.take(10)).toBeGreaterThan(0);
});

test("large frames are held to the byte rate", () => {
	let now = 0;
	const budget = new ReadBudget(() => now);
	const big = AGENT_BYTE_RATE.burst / 2;
	expect(budget.take(big)).toBe(0);
	expect(budget.take(big)).toBe(0);
	const wait = budget.take(big);
	expect(wait).toBe(Math.ceil((big / AGENT_BYTE_RATE.perSecond) * 1000));
	now += wait;
	expect(budget.take(big)).toBe(0);
});

test("a frame refused for now costs nothing", () => {
	let now = 0;
	const budget = new ReadBudget(() => now);
	for (let n = 0; n < AGENT_FRAME_RATE.burst; n += 1) budget.take(10);
	const first = budget.take(10);
	expect(budget.take(10)).toBe(first);
	now += first;
	expect(budget.take(10)).toBe(0);
});

test("an idle budget refills no further than the burst", () => {
	let now = 0;
	const budget = new ReadBudget(() => now);
	now += 3_600_000;
	for (let n = 0; n < AGENT_FRAME_RATE.burst; n += 1) expect(budget.take(10)).toBe(0);
	expect(budget.take(10)).toBeGreaterThan(0);
});
