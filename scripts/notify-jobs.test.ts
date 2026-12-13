import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

// The fake host lives under a directory keyed by the API port; a port of this
// run's own keeps a browser run on the same machine out of it.
vi.stubEnv("PORTIKUS_API_PORT", String(40_000 + (process.pid % 20_000)));
const { NOTIFY_FILE, readNotifyFile, resetNotifyStore } = await import(
	"../e2e/notify-jobs.js"
);
const { NOTIFY_FILE_OFF } = await import("../packages/contracts/src/notify.js");

describe("readNotifyFile", () => {
	beforeAll(resetNotifyStore);
	afterAll(async () => {
		await rm(dirname(dirname(dirname(NOTIFY_FILE))), { recursive: true, force: true });
		vi.unstubAllEnvs();
	});

	test("a missing settings file reads as every channel off", async () => {
		await rm(NOTIFY_FILE, { force: true });
		expect(await readNotifyFile()).toEqual(NOTIFY_FILE_OFF);
	});

	test("a settings file that cannot be parsed fails the read instead of reading as off", async () => {
		await mkdir(dirname(NOTIFY_FILE), { recursive: true });
		await writeFile(NOTIFY_FILE, "{ not json");
		await expect(readNotifyFile()).rejects.toThrow(SyntaxError);
	});

	test("a settings file that cannot be opened fails the read", async () => {
		await rm(NOTIFY_FILE, { force: true });
		await mkdir(NOTIFY_FILE, { recursive: true });
		try {
			await expect(readNotifyFile()).rejects.toMatchObject({ code: "EISDIR" });
		} finally {
			await rm(NOTIFY_FILE, { recursive: true, force: true });
		}
	});
});
