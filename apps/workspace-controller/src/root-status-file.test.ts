import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { isFreshStatus, readRootStatusFile } from "./root-status-file.js";

let dir: string;
beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "root-status-test-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const now = new Date("2026-12-13T12:00:00Z");

function write(body: string): string {
	const file = path.join(dir, `status-${Math.random()}.json`);
	fs.writeFileSync(file, body);
	return file;
}

describe("isFreshStatus", () => {
	test.each([
		["now", "2026-12-13T12:00:00Z", true],
		["exactly five minutes old", "2026-12-13T11:55:00Z", true],
		["just over five minutes old", "2026-12-13T11:54:59Z", false],
		["exactly a minute ahead", "2026-12-13T12:01:00Z", true],
		["just over a minute ahead", "2026-12-13T12:01:01Z", false],
		["an hour ahead, as after a clock that jumped back", "2026-12-13T13:00:00Z", false],
		["not a time", "yesterday", false],
		["empty", "", false],
	])("%s", (_name, observedAt, fresh) => {
		expect(isFreshStatus(observedAt, now)).toBe(fresh);
	});

	test("anything but a string is not fresh", () => {
		for (const value of [undefined, null, 1_765_627_200_000, {}]) {
			expect(isFreshStatus(value, now)).toBe(false);
		}
	});
});

describe("readRootStatusFile", () => {
	test("returns a fresh object as written", async () => {
		const body = { observedAt: "2026-12-13T11:59:00Z", extra: 1 };
		expect(await readRootStatusFile(write(JSON.stringify(body)), now)).toEqual(body);
	});

	test("a stale file, or one stamped in the future, gives null", async () => {
		for (const observedAt of ["2026-12-13T11:50:00Z", "2026-12-13T12:30:00Z"]) {
			expect(
				await readRootStatusFile(write(JSON.stringify({ observedAt })), now),
			).toBeNull();
		}
	});

	test("a missing file, bad JSON, or a non-object gives null", async () => {
		expect(await readRootStatusFile(path.join(dir, "absent.json"), now)).toBeNull();
		for (const text of ["not json", "null", "[]", '"text"', "7"]) {
			expect(await readRootStatusFile(write(text), now)).toBeNull();
		}
	});

	test("a file over 4 MB is treated as missing without being parsed", async () => {
		const padding = "x".repeat(4 * 1024 * 1024);
		const big = write(JSON.stringify({ observedAt: "2026-12-13T11:59:00Z", padding }));
		expect(await readRootStatusFile(big, now)).toBeNull();
	});

	test("a file just under 4 MB is still read", async () => {
		const padding = "x".repeat(4 * 1024 * 1024 - 100);
		const body = { observedAt: "2026-12-13T11:59:00Z", padding };
		expect(await readRootStatusFile(write(JSON.stringify(body)), now)).toEqual(body);
	});

	test("a directory where the file should be gives null", async () => {
		expect(await readRootStatusFile(dir, now)).toBeNull();
	});
});
