import { describe, expect, test } from "vitest";
// @ts-expect-error The shard script is a plain .mjs script with no type declarations.
import { packShards, parseTimings, ranAllShards } from "./e2e-shard-list.mjs";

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
