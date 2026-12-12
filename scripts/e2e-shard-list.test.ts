import { describe, expect, test } from "vitest";
// @ts-expect-error The shard script is a plain .mjs script with no type declarations.
import {
	addTimings,
	packShards,
	parseTimings,
	ranAllShards,
} from "./e2e-shard-list.mjs";

type Shard = { files: string[]; seconds: number };
const pack = (
	files: string[],
	timings: Record<string, number>,
	total: number,
): Shard[] => packShards(files, timings, total);

const files = Array.from(
	{ length: 40 },
	(_, i) => `f${String(i).padStart(2, "0")}.spec.ts`,
);
const timings = Object.fromEntries(files.map((file, i) => [file, ((i * 37) % 23) + 1]));

describe("packShards", () => {
	test("puts every file in exactly one shard", () => {
		const assigned = pack(files, timings, 5).flatMap((shard) => shard.files);
		expect(assigned.sort()).toEqual([...files].sort());
	});

	test("gives the same plan every time, whatever the input order", () => {
		const reversed = [...files].reverse();
		expect(pack(reversed, timings, 5)).toEqual(pack(files, timings, 5));
	});

	test("counts a file without a timing as the average", () => {
		const shards = pack(["a", "b", "new"], { a: 10, b: 20 }, 3);
		expect(shards.find((s) => s.files.includes("new"))?.seconds).toBe(15);
	});

	test("balances a sample to within the longest file", () => {
		const seconds = pack(files, timings, 5).map((shard) => shard.seconds);
		expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThanOrEqual(23);
	});
});

describe("parseTimings", () => {
	test("sums durations per file and ignores setup and other lines", () => {
		const log = [
			"job\tstep\t2026Z   \u001b[32m✓\u001b[39m    1 [setup] › e2e/environment.setup.ts:12:1 › env (233ms)",
			"job\tstep\t2026Z   ✓    2 [chromium] › e2e/files.spec.ts:435:2 › tree › one (3.0s)",
			"job\tstep\t2026Z   ✓    3 [chromium] › e2e/files.spec.ts:451:2 › tree › two (500ms)",
			"job\tstep\t2026Z   ✓    4 [docker] › e2e/admin-docker.spec.ts:29:1 › cache (2.0s)",
			"job\tstep\t2026Z   Running 3 tests",
		].join("\n");
		expect(parseTimings(log)).toEqual({
			"files.spec.ts": 3.5,
			"admin-docker.spec.ts": 2,
		});
	});

	test("times the WebGL terminal project", () => {
		const log =
			"job\tstep\t2026Z   ✓    5 [terminal-webgl] › e2e/terminal-webgl.spec.ts:20:1 › draws on a canvas (1.5s)";
		expect(parseTimings(log)).toEqual({ "terminal-webgl.spec.ts": 1.5 });
	});

	test("reads a duration Playwright prints in minutes", () => {
		const log = [
			"job\tstep\t2026Z   ✓    6 [chromium] › e2e/slow.spec.ts:10:1 › long (1.5m)",
			"job\tstep\t2026Z   ✓    7 [chromium] › e2e/slow.spec.ts:40:1 › longer (2m)",
		].join("\n");
		expect(parseTimings(log)).toEqual({ "slow.spec.ts": 210 });
	});

	test("times the health project", () => {
		const log =
			"job\tstep\t2026Z   ✓    8 [health] › e2e/admin-health.spec.ts:12:1 › shows a card (84.2s)";
		expect(parseTimings(log)).toEqual({ "admin-health.spec.ts": 84.2 });
	});

	test("times a project it has never heard of", () => {
		const log =
			"job\tstep\t2026Z   ✓    9 [future-project] › e2e/new.spec.ts:3:1 › works (4.0s)";
		expect(parseTimings(log)).toEqual({ "new.spec.ts": 4 });
	});
});

describe("ranAllShards", () => {
	const shard = (n: number, conclusion: string) => ({
		name: `Browser end-to-end tests (shard ${n} of 5)`,
		conclusion,
	});
	const gate = { name: "Browser end-to-end tests", conclusion: "success" };

	test("accepts a run whose every shard passed", () => {
		expect(ranAllShards([shard(1, "success"), shard(2, "success"), gate])).toBe(true);
	});

	test("rejects a push run that reused its pull request and skipped the shards", () => {
		expect(ranAllShards([shard(1, "skipped"), shard(2, "skipped"), gate])).toBe(false);
	});

	test("rejects a run with no shard jobs at all", () => {
		expect(ranAllShards([gate])).toBe(false);
	});
});

describe("addTimings", () => {
	test("sums a spec that ran in two shard jobs instead of keeping the last", () => {
		const first = parseTimings(
			"job\tstep\t2026Z   ✓    1 [chromium] › e2e/files.spec.ts:1:1 › one (3.0s)",
		);
		const second = parseTimings(
			"job\tstep\t2026Z   ✓    1 [docker] › e2e/files.spec.ts:9:1 › two (2.0s)\n" +
				"job\tstep\t2026Z   ✓    2 [docker] › e2e/other.spec.ts:1:1 › three (1.0s)",
		);
		const found = {};
		addTimings(found, first);
		addTimings(found, second);
		expect(found).toEqual({ "files.spec.ts": 5, "other.spec.ts": 1 });
	});
});
