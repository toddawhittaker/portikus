import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readShapingStatus } from "./shaping-status.js";

let dir: string;
beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "shaping-status-test-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const now = new Date("2026-12-13T12:00:00Z");

function write(body: unknown): string {
	const file = path.join(dir, `shaping-${Math.random()}.json`);
	fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
	return file;
}

const classes = {
	tunnel: { rateMbit: 20, sentBytes: 1_000, drops: 2 },
	workspaces: { rateMbit: 100, sentBytes: 9_000_000, drops: 0 },
};

describe("readShapingStatus", () => {
	test("reads both classes from a fresh file", async () => {
		const file = write({ observedAt: "2026-12-13T11:59:30Z", classes });
		expect(await readShapingStatus(now, file)).toEqual({
			observedAt: "2026-12-13T11:59:30Z",
			classes,
		});
	});

	test("a class that is off reads as null, and both off is still a status", async () => {
		const file = write({
			observedAt: "2026-12-13T11:59:30Z",
			classes: { tunnel: null, workspaces: classes.workspaces },
		});
		expect((await readShapingStatus(now, file))?.classes.tunnel).toBeNull();
		const off = write({
			observedAt: "2026-12-13T11:59:30Z",
			classes: { tunnel: null, workspaces: null },
		});
		expect(await readShapingStatus(now, off)).not.toBeNull();
	});

	test("a file older than five minutes, or ahead by over a minute, gives null", async () => {
		for (const observedAt of ["2026-12-13T11:54:59Z", "2026-12-13T12:01:01Z"]) {
			expect(await readShapingStatus(now, write({ observedAt, classes }))).toBeNull();
		}
		expect(
			await readShapingStatus(
				now,
				write({ observedAt: "2026-12-13T11:55:00Z", classes }),
			),
		).not.toBeNull();
	});

	test("a missing file, bad JSON, or a body not matching the contract gives null", async () => {
		expect(await readShapingStatus(now, path.join(dir, "absent.json"))).toBeNull();
		expect(await readShapingStatus(now, write("not json"))).toBeNull();
		const at = "2026-12-13T11:59:30Z";
		for (const body of [
			{ observedAt: at },
			{ observedAt: at, classes: {} },
			{ observedAt: at, classes: { tunnel: null } },
			{
				observedAt: at,
				classes: { tunnel: { rateMbit: 0, sentBytes: 0, drops: 0 }, workspaces: null },
			},
			{
				observedAt: at,
				classes: { tunnel: { rateMbit: 5, sentBytes: -1, drops: 0 }, workspaces: null },
			},
			{
				observedAt: at,
				classes: {
					tunnel: { rateMbit: "5", sentBytes: 1, drops: 0 },
					workspaces: null,
				},
			},
		]) {
			expect(await readShapingStatus(now, write(body))).toBeNull();
		}
	});

	test("a file over 4 MB gives null", async () => {
		const file = write({
			observedAt: "2026-12-13T11:59:30Z",
			classes,
			padding: "x".repeat(4 * 1024 * 1024),
		});
		expect(await readShapingStatus(now, file)).toBeNull();
	});
});
