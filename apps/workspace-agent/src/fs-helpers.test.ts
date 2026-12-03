import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { isDirectory, readText } from "./fs-helpers.js";

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pk-fs-helpers-"));
	await writeFile(join(dir, "file.txt"), "hello");
});

afterAll(() => rm(dir, { recursive: true, force: true }));

test("readText returns a file's text, and null for a folder or a missing file", async () => {
	expect(await readText(join(dir, "file.txt"))).toBe("hello");
	expect(await readText(dir)).toBeNull();
	expect(await readText(join(dir, "nope"))).toBeNull();
});

test("isDirectory is true only for a folder", async () => {
	expect(await isDirectory(dir)).toBe(true);
	expect(await isDirectory(join(dir, "file.txt"))).toBe(false);
	expect(await isDirectory(join(dir, "nope"))).toBe(false);
});
