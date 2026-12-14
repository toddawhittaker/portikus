import { describe, expect, test } from "vitest";
import { shapingReport } from "./health-shaping.js";

const MB = 1_000_000;

/** A status as the host writes it, `seconds` after 12:00:00. */
function status(
	seconds: number,
	workspaces: number | null,
	tunnel: number | null = null,
) {
	return {
		observedAt: new Date(Date.UTC(2026, 11, 13, 12, 0, seconds)).toISOString(),
		classes: {
			workspaces:
				workspaces === null ? null : { rateMbit: 100, sentBytes: workspaces, drops: 0 },
			tunnel: tunnel === null ? null : { rateMbit: 20, sentBytes: tunnel, drops: 0 },
		},
	};
}

describe("shapingReport", () => {
	test("the delta between the two newest readings, in Mbit/s", () => {
		// 7.5 MB in 60 s is 1 Mbit/s.
		const report = shapingReport([
			status(60, 17.5 * MB, 5 * MB),
			status(0, 10 * MB, 3.5 * MB),
		]);
		expect(report?.workspaces?.rateMbit).toBe(100);
		expect(report?.workspaces?.usedMbit).toBeCloseTo(1, 6);
		expect(report?.tunnel?.rateMbit).toBe(20);
		expect(report?.tunnel?.usedMbit).toBeCloseTo(0.2, 6);
	});

	test("a class that is off is null, the other still reports", () => {
		const report = shapingReport([status(60, 2 * MB, null), status(0, 1 * MB, null)]);
		expect(report?.tunnel).toBeNull();
		expect(report?.workspaces?.usedMbit).not.toBeNull();
	});

	test("no shaping in the newest sample gives null, even if an older one had it", () => {
		expect(shapingReport([null, status(0, 1)])).toBeNull();
		expect(shapingReport([])).toBeNull();
		expect(shapingReport([{ nonsense: true }])).toBeNull();
	});

	test("one sample shows the budget but no use", () => {
		expect(shapingReport([status(0, 5 * MB)])).toEqual({
			workspaces: { rateMbit: 100, usedMbit: null },
			tunnel: null,
		});
	});

	test("a counter that went backwards gives no use", () => {
		const report = shapingReport([status(60, 1 * MB), status(0, 9 * MB)]);
		expect(report?.workspaces).toEqual({ rateMbit: 100, usedMbit: null });
	});

	test("a gap of over two sample intervals gives no use; exactly two is fine", () => {
		expect(
			shapingReport([status(121, 2 * MB), status(0, 1 * MB)])?.workspaces?.usedMbit,
		).toBeNull();
		expect(
			shapingReport([status(120, 2 * MB), status(0, 1 * MB)])?.workspaces?.usedMbit,
		).not.toBeNull();
	});

	test("a class that was off before has no use yet", () => {
		const report = shapingReport([status(60, 2 * MB, 1 * MB), status(0, 1 * MB, null)]);
		expect(report?.tunnel).toEqual({ rateMbit: 20, usedMbit: null });
		expect(report?.workspaces?.usedMbit).not.toBeNull();
	});

	test("two samples that carry one reading compare against the next earlier one", () => {
		const report = shapingReport([
			status(60, 17.5 * MB),
			status(60, 17.5 * MB),
			status(0, 10 * MB),
		]);
		expect(report?.workspaces?.usedMbit).toBeCloseTo(1, 6);
	});

	test("an unreadable earlier sample is skipped", () => {
		const report = shapingReport([
			status(60, 17.5 * MB),
			"garbage",
			status(0, 10 * MB),
		]);
		expect(report?.workspaces?.usedMbit).toBeCloseTo(1, 6);
	});
});
