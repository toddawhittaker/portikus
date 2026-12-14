import { expect, test } from "vitest";
import { networkThrottleSummary } from "./networkThrottle.js";

const AT = "2026-09-26T12:00:00.000Z";

test("one direction reads as the student's reason for the slowdown", () => {
	expect(
		networkThrottleSummary({
			at: AT,
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		}),
	).toBe("Slowed to 2 Mbit/s up because it uploaded over 5 Mbit/s for 15 minutes");
	expect(
		networkThrottleSummary({
			at: AT,
			windowMinutes: 5,
			up: null,
			down: { averageMbit: 1500, thresholdMbit: 1000, rateMbit: 100 },
		}),
	).toBe(
		"Slowed to 100 Mbit/s down because it downloaded over 1,000 Mbit/s for 5 minutes",
	);
});

test("both directions share one sentence; a row with neither says only Slowed", () => {
	expect(
		networkThrottleSummary({
			at: AT,
			windowMinutes: 15,
			up: { averageMbit: 7, thresholdMbit: 5, rateMbit: 2 },
			down: { averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
		}),
	).toBe(
		"Slowed to 2 Mbit/s up because it uploaded over 5 Mbit/s for 15 minutes, and to 10 Mbit/s down because it downloaded over 100 Mbit/s for 15 minutes",
	);
	expect(
		networkThrottleSummary({ at: AT, windowMinutes: 15, up: null, down: null }),
	).toBe("Slowed");
});
