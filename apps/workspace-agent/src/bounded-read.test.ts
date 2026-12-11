/**
 * Reading a project file within a byte budget (SPEC.md §24.2): special files
 * are refused without blocking, and a file never yields more than its limit,
 * even when it grows during the read.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { readBounded } from "./bounded-read.js";

let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pk-bounded-"));
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

test("a regular file within the limit is read whole", async () => {
	const path = join(dir, "small.txt");
	await writeFile(path, "hello");
	expect(await readBounded(path, 5)).toEqual({
		status: "ok",
		bytes: Buffer.from("hello"),
	});
});

test("a file over the limit is too large", async () => {
	const path = join(dir, "big.txt");
	await writeFile(path, "123456");
	expect(await readBounded(path, 5)).toEqual({ status: "too-large" });
});

test("a missing file throws the usual ENOENT", async () => {
	await expect(readBounded(join(dir, "nope"), 5)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

test("a folder is reported as a folder", async () => {
	const path = join(dir, "folder");
	await mkdir(path);
	expect(await readBounded(path, 5)).toEqual({ status: "directory" });
});

test("a named pipe with no writer is refused without blocking", async () => {
	const path = join(dir, "pipe");
	execFileSync("mkfifo", [path]);
	expect(await readBounded(path, 5)).toEqual({ status: "not-regular" });
});

test("an open handle is read from its start and left open", async () => {
	const path = join(dir, "handle.txt");
	await writeFile(path, "abcdef");
	const handle = await open(path, "r");
	try {
		await handle.read(Buffer.alloc(3), 0, 3);
		expect(await readBounded(handle, 10)).toEqual({
			status: "ok",
			bytes: Buffer.from("abcdef"),
		});
		expect((await handle.stat()).size).toBe(6);
	} finally {
		await handle.close();
	}
});

test("a file that grows after its size is checked stops one byte past the limit", async () => {
	const limit = 200 * 1024;
	const path = join(dir, "growing.txt");
	await writeFile(path, "x");
	const handle = await open(path, "r");
	const proto = Object.getPrototypeOf(handle);
	const stat = proto.stat;
	const read = proto.read;
	let bytesRead = 0;
	vi.spyOn(proto, "stat").mockImplementation(async function (this: unknown) {
		const info = await stat.call(this);
		appendFileSync(path, Buffer.alloc(limit * 4, 0x61));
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
	try {
		expect(await readBounded(handle, limit)).toEqual({ status: "too-large" });
	} finally {
		await handle.close();
	}
	expect(bytesRead).toBe(limit + 1);
});

test("noFollow refuses a symbolic link and still reads a plain file", async () => {
	const target = join(dir, "link-target.txt");
	await writeFile(target, "hi");
	const link = join(dir, "link");
	await symlink(target, link);
	expect(await readBounded(link, 5, { noFollow: true })).toEqual({
		status: "not-regular",
	});
	expect(await readBounded(target, 5, { noFollow: true })).toEqual({
		status: "ok",
		bytes: Buffer.from("hi"),
	});
	// Without the option a link is followed, as before.
	expect(await readBounded(link, 5)).toEqual({
		status: "ok",
		bytes: Buffer.from("hi"),
	});
});
