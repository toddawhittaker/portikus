// Run with: node --test e2e/demo/clock.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { fastSpeed, quietTail, spanSpeed, VideoClock } from "./clock.ts";

test("without spans or holds, video time is take time from the start", () => {
	const clock = new VideoClock(100);
	assert.equal(clock.at(100), 0);
	assert.equal(clock.at(112.5), 12.5);
});

test("a fast-forward span plays shorter, and only the part already reached counts", () => {
	const clock = new VideoClock(0);
	clock.spans.push({ from: 10, to: 26, speed: 8 });
	assert.equal(clock.at(10), 10);
	assert.equal(clock.at(18), 11);
	assert.equal(clock.at(26), 12);
	assert.equal(clock.at(30), 16);
});

test("a hold lengthens everything after its moment, not the moment itself", () => {
	const clock = new VideoClock(0);
	clock.holds.push({ t: 20, seconds: 4 });
	assert.equal(clock.at(20), 20);
	assert.equal(clock.at(20.5), 24.5);
	assert.equal(clock.at(30), 34);
});

test("spans and holds add up in order", () => {
	const clock = new VideoClock(0);
	clock.spans.push({ from: 5, to: 13, speed: 8 });
	clock.holds.push({ t: 15, seconds: 2.5 });
	clock.spans.push({ from: 20, to: 40, speed: 20 });
	// 5 normal, 8 s as 1, 2 normal, then the hold.
	assert.equal(clock.at(15), 8);
	assert.equal(clock.at(20), 15.5);
	assert.equal(clock.at(40), 16.5);
});

test("a frame's duration covers a hold that falls inside it", () => {
	const clock = new VideoClock(0);
	clock.holds.push({ t: 10.2, seconds: 3 });
	// The frame captured at 10.0 is on screen when the hold starts.
	assert.equal(clock.at(10.5) - clock.at(10), 3.5);
});

test("a span plays eight times faster while the narrator has more to say", () => {
	assert.equal(spanSpeed(40, 6), fastSpeed);
	assert.equal(spanSpeed(8, 0), fastSpeed);
});

test("a span that would outlast the narration ends a moment after it", () => {
	// 120 s of Claude working with 4 s of narration left plays in 5 s.
	assert.equal(120 / spanSpeed(120, 4), 4 + quietTail);
	// With the narrator already silent, it plays in the quiet tail alone.
	assert.equal(90 / spanSpeed(90, -3), quietTail);
});
