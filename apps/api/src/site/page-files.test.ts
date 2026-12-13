import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readOperatorPlatforms, readProxyHostsFile } from "./page-files.js";

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return { ...fs, existsSync: vi.fn(fs.existsSync) };
});

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "page-files-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function fakeLog() {
	return { warn: vi.fn() };
}

test("a broken host list reads as empty and says which file it was", async () => {
	const path = join(dir, "operator-proxy-hosts.json");
	await writeFile(path, "{ not json");
	const log = fakeLog();
	expect(await readProxyHostsFile(path, log)).toEqual([]);
	expect(log.warn).toHaveBeenCalledOnce();
	expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ path });
});

test("a host list in the wrong shape is logged too", async () => {
	const path = join(dir, "operator-proxy-hosts.json");
	await writeFile(path, JSON.stringify({ version: 2, hosts: ["a.example"] }));
	const log = fakeLog();
	expect(await readProxyHostsFile(path, log)).toEqual([]);
	expect(log.warn).toHaveBeenCalledOnce();
});

test("a missing host list is empty without a warning", async () => {
	const log = fakeLog();
	expect(await readProxyHostsFile(join(dir, "absent.json"), log)).toEqual([]);
	expect(log.warn).not.toHaveBeenCalled();
});

test("a good host list is read without a warning", async () => {
	const path = join(dir, "proxy-hosts.json");
	await writeFile(path, JSON.stringify({ version: 1, hosts: ["a.example"] }));
	const log = fakeLog();
	expect(await readProxyHostsFile(path, log)).toEqual(["a.example"]);
	expect(log.warn).not.toHaveBeenCalled();
});

test("a broken operator platforms file reads as empty and says which file it was", async () => {
	const path = join(dir, "lti-platforms.json");
	await writeFile(path, "[{");
	const log = fakeLog();
	expect(await readOperatorPlatforms(path, log)).toEqual([]);
	expect(log.warn).toHaveBeenCalledOnce();
	expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ path });
});

test("a missing operator platforms file is empty without a warning", async () => {
	const log = fakeLog();
	expect(await readOperatorPlatforms(join(dir, "absent.json"), log)).toEqual([]);
	expect(await readOperatorPlatforms(undefined, log)).toEqual([]);
	expect(log.warn).not.toHaveBeenCalled();
});

test("a file removed between a look and the read is missing, not broken", async () => {
	// Any existence check made first sees the file; the read then finds it gone.
	vi.mocked(existsSync).mockReturnValue(true);
	try {
		const log = fakeLog();
		expect(await readProxyHostsFile(join(dir, "gone.json"), log)).toEqual([]);
		expect(await readOperatorPlatforms(join(dir, "gone.json"), log)).toEqual([]);
		expect(log.warn).not.toHaveBeenCalled();
	} finally {
		vi.mocked(existsSync).mockRestore();
	}
});
