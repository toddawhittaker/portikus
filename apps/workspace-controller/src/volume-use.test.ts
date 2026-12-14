import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readVolumeUse } from "./volume-use.js";

let dir: string;
beforeAll(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "volume-use-test-"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const now = new Date("2026-12-13T12:00:00Z");
const A = "ws-a2f20a03245741ecac6aa0b2";
const B = "ws-3ed1bc450c72458096538baa";

/** Write a status file as the lvm role's timer does, and return its path. */
function writeStatus(body: unknown): string {
	const file = path.join(dir, `volumes-${Math.random()}.json`);
	fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
	return file;
}

/** LV names as `lvs` printed them on the rehearsal VM, with made-up byte counts. */
const volumes = {
	"containers_portikus_ws--a2f20a03245741ecac6aa0b2": 1_000,
	"custom_portikus_ws--a2f20a03245741ecac6aa0b2--home": 2_000,
	"custom_portikus_ws--a2f20a03245741ecac6aa0b2--docker": 3_000,
	"custom_portikus_ws--a2f20a03245741ecac6aa0b2--recovery": 4_000,
	"containers_portikus_ws--3ed1bc450c72458096538baa": 10,
	"custom_portikus_ws--3ed1bc450c72458096538baa--home": 20,
	"custom_portikus_ws--3ed1bc450c72458096538baa--docker": 0,
	"custom_portikus_ws--3ed1bc450c72458096538baa--recovery": 40,
	// Never a workspace's own: image, seed, backups, snapshot, kept home, import.
	images_b7cfaf8799db2078d6eaf498a12a9c241d93e53f7115fcdb927c4aa0681ccf58: 9_999,
	"custom_portikus_portikus--docker--seed": 9_999,
	"custom_default_portikus--backups": 9_999,
	"containers_portikus_ws--a2f20a03245741ecac6aa0b2-snap0": 9_999,
	"custom_portikus_ws--a2f20a03245741ecac6aa0b2--home-pre--upgrade": 9_999,
	"custom_portikus_ws--a2f20a03245741ecac6aa0b2--home--replaced--1765000000": 9_999,
	"custom_portikus_ws--a2f20a03245741ecac6aa0b2--home--import": 9_999,
	thinpool: 9_999,
};

describe("readVolumeUse", () => {
	test("maps each workspace's root, home, Docker and recovery volumes", async () => {
		const file = writeStatus({ observedAt: "2026-12-13T11:59:00Z", volumes });
		expect(await readVolumeUse(now, "portikus", file)).toEqual({
			[A]: {
				rootBytes: 1_000,
				homeBytes: 2_000,
				dockerBytes: 3_000,
				recoveryBytes: 4_000,
			},
			[B]: { rootBytes: 10, homeBytes: 20, dockerBytes: 0, recoveryBytes: 40 },
		});
	});

	test("reads only the controller's own project, whose hyphens Incus doubles", async () => {
		const file = writeStatus({
			observedAt: "2026-12-13T11:59:00Z",
			volumes: {
				"containers_my--class_ws--a2f20a03245741ecac6aa0b2": 5,
				"containers_portikus_ws--3ed1bc450c72458096538baa": 7,
			},
		});
		expect(await readVolumeUse(now, "my-class", file)).toEqual({
			[A]: { rootBytes: 5, homeBytes: 0, dockerBytes: 0, recoveryBytes: 0 },
		});
	});

	test("a volume missing from the file counts as zero", async () => {
		const file = writeStatus({
			observedAt: "2026-12-13T11:59:00Z",
			volumes: { "custom_portikus_ws--a2f20a03245741ecac6aa0b2--docker": 3 },
		});
		expect(await readVolumeUse(now, "portikus", file)).toEqual({
			[A]: { rootBytes: 0, homeBytes: 0, dockerBytes: 3, recoveryBytes: 0 },
		});
	});

	test("a figure that is not a whole non-negative number is skipped", async () => {
		const file = writeStatus({
			observedAt: "2026-12-13T11:59:00Z",
			volumes: {
				"containers_portikus_ws--a2f20a03245741ecac6aa0b2": "12",
				"custom_portikus_ws--a2f20a03245741ecac6aa0b2--home": -1,
				"custom_portikus_ws--a2f20a03245741ecac6aa0b2--docker": 1.5,
				"custom_portikus_ws--a2f20a03245741ecac6aa0b2--recovery": 8,
			},
		});
		expect(await readVolumeUse(now, "portikus", file)).toEqual({
			[A]: { rootBytes: 0, homeBytes: 0, dockerBytes: 0, recoveryBytes: 8 },
		});
	});

	test("an empty pool gives an empty record, not null", async () => {
		const file = writeStatus({ observedAt: "2026-12-13T11:59:00Z", volumes: {} });
		expect(await readVolumeUse(now, "portikus", file)).toEqual({});
	});

	test("a file older than five minutes is ignored; one exactly five is not", async () => {
		expect(
			await readVolumeUse(
				now,
				"portikus",
				writeStatus({ observedAt: "2026-12-13T11:54:59Z", volumes }),
			),
		).toBeNull();
		expect(
			await readVolumeUse(
				now,
				"portikus",
				writeStatus({ observedAt: "2026-12-13T11:55:00Z", volumes }),
			),
		).not.toBeNull();
	});

	test("a file stamped over a minute ahead is ignored", async () => {
		for (const [observedAt, fresh] of [
			["2026-12-13T12:01:00Z", true],
			["2026-12-13T12:01:01Z", false],
		] as const) {
			const result = await readVolumeUse(
				now,
				"portikus",
				writeStatus({ observedAt, volumes }),
			);
			expect(result !== null).toBe(fresh);
		}
	});

	test("a file over 4 MB is treated as missing", async () => {
		const file = writeStatus({
			observedAt: "2026-12-13T11:59:00Z",
			volumes,
			padding: "x".repeat(4 * 1024 * 1024),
		});
		expect(await readVolumeUse(now, "portikus", file)).toBeNull();
	});

	test("a missing, unreadable or malformed file gives null", async () => {
		expect(
			await readVolumeUse(now, "portikus", path.join(dir, "absent.json")),
		).toBeNull();
		expect(await readVolumeUse(now, "portikus", writeStatus("not json"))).toBeNull();
		expect(await readVolumeUse(now, "portikus", writeStatus("null"))).toBeNull();
		expect(
			await readVolumeUse(
				now,
				"portikus",
				writeStatus({ observedAt: "2026-12-13T11:59:00Z" }),
			),
		).toBeNull();
		expect(
			await readVolumeUse(
				now,
				"portikus",
				writeStatus({ observedAt: "not a time", volumes }),
			),
		).toBeNull();
	});
});
