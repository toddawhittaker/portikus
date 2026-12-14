import type { NetworkThrottle } from "@portikus/contracts";
import { expect, test } from "vitest";
import { shortTime } from "../text.js";
import {
	directionAt,
	directionWindow,
	networkThrottleSummary,
	throttledSince,
} from "./networkThrottle.js";

const AT = "2026-09-26T12:00:00.000Z";
const LATER = "2026-09-26T12:20:00.000Z";

test("one direction reads as the student's reason for the slowdown, since when", () => {
	expect(
		networkThrottleSummary({
			at: AT,
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		}),
	).toBe(
		`Slowed to 2 Mbit/s up since ${shortTime(AT)} because it uploaded over 5 Mbit/s for 15 minutes`,
	);
	expect(
		networkThrottleSummary({
			at: AT,
			windowMinutes: 5,
			up: null,
			down: { averageMbit: 1500, thresholdMbit: 1000, rateMbit: 100 },
		}),
	).toBe(
		`Slowed to 100 Mbit/s down since ${shortTime(AT)} because it downloaded over 1,000 Mbit/s for 5 minutes`,
	);
});

test("both directions share one sentence, each with its own time; a row with neither says only Slowed", () => {
	expect(
		networkThrottleSummary({
			at: AT,
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: { at: LATER, averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
		}),
	).toBe(
		`Slowed to 2 Mbit/s up since ${shortTime(AT)} because it uploaded over 5 Mbit/s for 15 minutes, and to 10 Mbit/s down since ${shortTime(LATER)} because it downloaded over 100 Mbit/s for 15 minutes`,
	);
	expect(
		networkThrottleSummary({ at: AT, windowMinutes: 15, up: null, down: null }),
	).toBe("Slowed");
});

const BOTH: NetworkThrottle = {
	at: AT,
	windowMinutes: 15,
	up: { at: LATER, averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
	down: { averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
};

test("a direction's time is its own, or the throttle's in an older row", () => {
	expect(directionAt(BOTH, BOTH.up ?? never())).toBe(LATER);
	expect(directionAt(BOTH, BOTH.down ?? never())).toBe(AT);
});

test("each direction is quoted over its own window, or the throttle's in an older row", () => {
	expect(directionWindow(BOTH, BOTH.up ?? never())).toBe(15);
	expect(directionWindow(BOTH, { ...(BOTH.up ?? never()), windowMinutes: 5 })).toBe(5);
	const text = networkThrottleSummary({
		...BOTH,
		up: { ...(BOTH.up ?? never()), windowMinutes: 5 },
	});
	expect(text).toContain("because it uploaded over 5 Mbit/s for 5 minutes");
	expect(text).toContain("because it downloaded over 100 Mbit/s for 15 minutes");
});

test("the slowdown began when the earliest direction still slowed did, not when one that has lifted did", () => {
	expect(throttledSince(BOTH)).toBe(AT);
	expect(throttledSince({ ...BOTH, down: null })).toBe(LATER);
	expect(throttledSince({ ...BOTH, up: null, down: null })).toBe(AT);
});

function never(): never {
	throw new Error("fixture has both directions");
}
