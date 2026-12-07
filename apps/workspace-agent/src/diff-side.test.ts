/**
 * The working-tree side of a diff (SPEC.md §12.6, §24.2): read within
 * `MAX_DIFF_SIDE_BYTES`, never a special file, and never more than the
 * budget when the file grows during the read.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DIFF_SIDE_BYTES } from "@portikus/contracts";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { MISSING, readWorkingTree } from "./diff-side.js";

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pk-diff-side-"));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

test("a small working-tree file is read whole", async () => {
	const path = join(dir, "a.txt");
	await writeFile(path, "hello\n");
	expect(await readWorkingTree(path)).toEqual({
		content: Buffer.from("hello\n"),
		tooLarge: false,
	});
});

test("a missing file or a named pipe is no side at all", async () => {
	expect(await readWorkingTree(join(dir, "gone.txt"))).toEqual(MISSING);
	const pipe = join(dir, "pipe");
	execFileSync("mkfifo", [pipe]);
	expect(await readWorkingTree(pipe)).toEqual(MISSING);
});

test("a file over the limit is too large", async () => {
	const path = join(dir, "big.txt");
	await writeFile(path, Buffer.alloc(MAX_DIFF_SIDE_BYTES + 1, 0x61));
	expect(await readWorkingTree(path)).toEqual({ content: null, tooLarge: true });
});

test("a file that grows during the read stays within the diff budget", async () => {
	const path = join(dir, "growing.txt");
	await writeFile(path, "start\n");
	// Every handle shares one prototype; grow the file right after its size
	// is checked, as a build writing it would.
	const probe = await open(path, "r");
	const proto = Object.getPrototypeOf(probe);
	await probe.close();
	const stat = proto.stat;
	const read = proto.read;
	let bytesRead = 0;
	vi.spyOn(proto, "stat").mockImplementation(async function (this: unknown) {
		const info = await stat.call(this);
		appendFileSync(path, Buffer.alloc(MAX_DIFF_SIDE_BYTES * 2, 0x61));
		return info;
	});
	vi.spyOn(proto, "read").mockImplementation(async function (
		this: unknown,
		...args: unknown[]
	) {
		const result = await read.apply(this, args);
		bytesRead += result.bytesRead;
		return result;
	});
	expect(await readWorkingTree(path)).toEqual({ content: null, tooLarge: true });
	expect(bytesRead).toBeLessThanOrEqual(MAX_DIFF_SIDE_BYTES + 1);
});
