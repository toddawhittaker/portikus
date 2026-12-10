// Run with: node --test e2e/demo/clock.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fastSpeed,
	lateBy,
	quietTail,
	readClock,
	showFrames,
	spanSpeed,
	topUp,
	VideoClock,
} from "./clock.ts";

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
	assert.equal(spanSpeed(4, 0), fastSpeed);
});

test("a span that would outlast the narration ends a moment after it", () => {
	// 120 s of Claude working with 4 s of narration left plays in 5 s.
	assert.equal(120 / spanSpeed(120, 4), 4 + quietTail);
	// With the narrator already silent, it plays in the quiet tail alone.
	assert.equal(90 / spanSpeed(90, -3), quietTail);
});

test("the page clock reads back from its two greys", () => {
	// 3.250 s past a five-second mark: seconds grey 170, milliseconds grey 20 + 0.25 * 215.
	const shown = readClock(20 + 0.25 * 215, 170);
	assert.ok(shown !== undefined && Math.abs(shown - 3.25) < 0.001);
	assert.equal(readClock(100, 95), undefined);
	assert.equal(readClock(250, 70), undefined);
});

test("a frame's lateness comes from its stamp and the clock it shows", () => {
	// Stamped at 2.0 s past a five-second mark, showing 0.8: 1.2 s late.
	const late = lateBy(1_700_000_007.0, 0.8);
	assert.ok(late !== undefined && Math.abs(late - 1.2) < 1e-6);
	// Showing a moment just after its stamp is jitter, not lateness.
	const early = lateBy(1_700_000_007.0, 2.1);
	assert.ok(early !== undefined && Math.abs(early + 0.1) < 1e-6);
	// Far ahead of its stamp is a misread.
	assert.equal(lateBy(1_700_000_007.0, 2.6), undefined);
});

test("frames add up to the video's length exactly, however tightly packed", () => {
	// A sped-up span: 600 frames in one second of video, then normal frames.
	const frames = [
		...Array.from({ length: 600 }, (_, i) => ({ file: `a${i}`, at: 10 + i / 600 })),
		{ file: "b", at: 11 },
		{ file: "c", at: 11.5 },
	];
	const shown = showFrames(frames, 12);
	const total = shown.reduce((sum, f) => sum + f.seconds, 0);
	assert.ok(Math.abs(total - 12) < 1e-9);
	assert.ok(shown.slice(0, -1).every((f) => f.seconds >= 1 / 60 - 1e-9));
	// The packed second keeps about one frame per video frame, the newest of each.
	assert.ok(shown.length > 55 && shown.length < 65);
	assert.equal(shown.at(-1)?.file, "c");
});

test("a frame's time on screen runs to the next frame's", () => {
	const shown = showFrames(
		[
			{ file: "x", at: 0.2 },
			{ file: "y", at: 1 },
		],
		3,
	);
	assert.deepEqual(shown, [
		{ file: "x", seconds: 1 },
		{ file: "y", seconds: 2 },
	]);
});

test("a pause between scenes is topped up to its length by a hold", () => {
	assert.equal(topUp(100, 100.5, 2), 1.5);
	assert.equal(topUp(100, 100, 2.5), 2.5);
});

test("a silence already as long as the pause, or longer, gets no hold", () => {
	assert.equal(topUp(100, 102, 2), 0);
	assert.equal(topUp(100, 104, 2), 0);
	assert.equal(topUp(100, 100.3, 0), 0);
});

test("a beat said right after the last words waits out the breath", () => {
	assert.ok(Math.abs(topUp(100, 100.1, 0.6) - 0.5) < 1e-9);
	assert.equal(topUp(100, 100.8, 0.6), 0);
});
