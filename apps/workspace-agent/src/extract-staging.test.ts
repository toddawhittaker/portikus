/**
 * Extraction into a fresh staging folder (SPEC.md §11.2, §24.6): the byte
 * and entry caps are counted while the zip is decompressed, and a zip that
 * passes either cap leaves nothing behind, not even the staging folder.
 * The caps are made tiny here so each case stays small.
 */
import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { extractZip } from "./extract.js";
import { makeZip } from "./test-support/make-zip.js";

vi.mock("@portikus/contracts", async (original) => ({
	...(await original<typeof import("@portikus/contracts")>()),
	MAX_EXTRACT_BYTES: 4096,
	MAX_EXTRACT_ENTRIES: 4,
}));

let homeDir: string;
let project: string;

beforeEach(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-staging-"));
	project = join(homeDir, "projects", "alpha");
	await mkdir(project, { recursive: true });
});

afterEach(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

function openHandles(): Promise<number> {
	return readdir("/proc/self/fd").then((fds) => fds.length);
}

/** The project holds the zip and nothing else: no folder, no staging leftovers. */
async function expectOnlyZip(): Promise<void> {
	expect(await readdir(project)).toEqual(["starter.zip"]);
}

describe("a zip that passes a cap while it unpacks", () => {
	test("too many entries, counting the folders it implies, leaves nothing behind", async () => {
		// Two entries pass the header check, but they need three folders too.
		await writeFile(
			join(project, "starter.zip"),
			makeZip([
				{ name: "a/b/c/deep.txt", data: "x" },
				{ name: "top.txt", data: "y" },
			]),
		);
		await expect(extractZip(homeDir, "alpha", "starter.zip")).rejects.toMatchObject({
			code: "FILE_TOO_LARGE",
		});
		await expectOnlyZip();
	});

	test("passing the entry cap on a file closes every handle it opened", async () => {
		// Four entries pass the header check; the folder makes the file the fifth.
		await writeFile(
			join(project, "starter.zip"),
			makeZip([
				{ name: "a/one.txt", data: "1" },
				{ name: "a/two.txt", data: "2" },
				{ name: "a/three.txt", data: "3" },
				{ name: "top.txt", data: "4" },
			]),
		);
		const before = await openHandles();
		await expect(extractZip(homeDir, "alpha", "starter.zip")).rejects.toMatchObject({
			code: "FILE_TOO_LARGE",
		});
		expect(await openHandles()).toBe(before);
		await expectOnlyZip();
	});

	test("passing the entry cap on a folder closes every handle it opened", async () => {
		await writeFile(
			join(project, "starter.zip"),
			makeZip([
				{ name: "one.txt", data: "1" },
				{ name: "two.txt", data: "2" },
				{ name: "three.txt", data: "3" },
				{ name: "a/b/deep.txt", data: "4" },
			]),
		);
		const before = await openHandles();
		await expect(extractZip(homeDir, "alpha", "starter.zip")).rejects.toMatchObject({
			code: "FILE_TOO_LARGE",
		});
		expect(await openHandles()).toBe(before);
		await expectOnlyZip();
	});

	test("more bytes than its headers declare leaves nothing behind", async () => {
		await writeFile(
			join(project, "starter.zip"),
			makeZip([
				{ name: "small.txt", data: "fine" },
				{ name: "liar.bin", zeros: 100_000, declaredSize: 10 },
			]),
		);
		await expect(extractZip(homeDir, "alpha", "starter.zip")).rejects.toMatchObject({
			code: "FILE_TOO_LARGE",
		});
		await expectOnlyZip();
	});

	test("a declared size past the byte cap is refused before anything is written", async () => {
		await writeFile(
			join(project, "starter.zip"),
			makeZip([{ name: "big.bin", zeros: 5000 }]),
		);
		await expect(extractZip(homeDir, "alpha", "starter.zip")).rejects.toMatchObject({
			code: "FILE_TOO_LARGE",
		});
		await expectOnlyZip();
	});

	test("a zip within both caps is renamed into place whole", async () => {
		await writeFile(
			join(project, "starter.zip"),
			makeZip([
				{ name: "src/", mode: 0o40755 },
				{ name: "src/app.js", zeros: 3000 },
				{ name: "README.md", data: "# hi\n" },
			]),
		);
		expect(await extractZip(homeDir, "alpha", "starter.zip")).toBe("starter");
		expect((await readdir(project)).sort()).toEqual(["starter", "starter.zip"]);
		expect((await lstat(join(project, "starter", "src", "app.js"))).size).toBe(3000);
		expect(await readFile(join(project, "starter", "README.md"), "utf8")).toBe(
			"# hi\n",
		);
	});
});
