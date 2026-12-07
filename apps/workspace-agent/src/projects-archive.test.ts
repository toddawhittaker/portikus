import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readlink,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

/** File names whose lstats a test waits on: how many more to see, and the waiter to wake. */
const lstatWaiters = vi.hoisted(
	() => new Map<string, { remaining: number; wake: () => void }>(),
);

// lstat is passed through unchanged; it only tells a waiting test that a
// file's metadata has been read. The walk reaches a file through its
// folder's handle, so the name is matched, not the whole path.
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	const lstat = fs.lstat as (...args: unknown[]) => ReturnType<typeof fs.lstat>;
	return {
		...fs,
		lstat: async (path: string, ...rest: unknown[]) => {
			const info = await lstat(path, ...rest);
			const name = String(path).split("/").at(-1) ?? "";
			const waiter = lstatWaiters.get(name);
			if (waiter) {
				waiter.remaining -= 1;
				if (waiter.remaining === 0) {
					lstatWaiters.delete(name);
					waiter.wake();
				}
			}
			return info;
		},
	};
});

/** Resolves once `count` more lstats of a file named `name` have returned. */
function nextLstat(name: string, count = 1): Promise<void> {
	return new Promise((wake) => lstatWaiters.set(name, { remaining: count, wake }));
}

const { archiveProjectPaths } = await import("./project-archive.js");
const { buildServer } = await import("./server.js");

const run = promisify(execFile);
const TOKEN = "b".repeat(64);

let root: string;
let projects: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "portikus-archive-"));
	projects = join(root, "projects");
	await mkdir(projects);
});

/** Zip the paths of a project under `root`; no path means the whole project. */
function archive(
	slug: string,
	paths: string[] = [],
	signal = new AbortController().signal,
) {
	return archiveProjectPaths(root, slug, paths, signal);
}

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function drain(stream: Readable): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks);
}

/** Write the zip to disk and list its entries with unzip's own tools. */
async function entries(zip: Buffer): Promise<string[]> {
	const path = join(root, "out.zip");
	await writeFile(path, zip);
	await run("unzip", ["-tq", path]);
	const { stdout } = await run("zipinfo", ["-1", path]);
	return stdout.trim().split("\n").sort();
}

test("a folder zips its tree under one top-level entry, empty folders included", async () => {
	const alpha = join(projects, "alpha");
	await mkdir(join(alpha, "src", "empty"), { recursive: true });
	await writeFile(join(alpha, "README.md"), "hello\n");
	await writeFile(join(alpha, "src", "a.ts"), "x".repeat(100_000));
	const zip = await drain(await archive("alpha"));
	expect(await entries(zip)).toEqual([
		"alpha/",
		"alpha/README.md",
		"alpha/src/",
		"alpha/src/a.ts",
		"alpha/src/empty/",
	]);
	const out = join(root, "x");
	await run("unzip", ["-q", join(root, "out.zip"), "-d", out]);
	expect((await run("cat", [join(out, "alpha", "src", "a.ts")])).stdout).toBe(
		"x".repeat(100_000),
	);
});

test("a folder named - zips its contents", async () => {
	const dash = join(projects, "alpha", "-");
	await mkdir(dash, { recursive: true });
	await writeFile(join(dash, "file.txt"), "content\n");
	const zip = await drain(await archive("alpha", ["-"]));
	expect(await entries(zip)).toEqual(["-/", "-/file.txt"]);
});

test("symlinks inside and out of the project are stored as links, never followed", async () => {
	const secret = join(root, "secret.txt");
	await writeFile(secret, "TOP-SECRET-OUTSIDE\n");
	const alpha = join(projects, "alpha");
	await mkdir(alpha);
	await writeFile(join(alpha, "file.txt"), "content\n");
	await symlink("file.txt", join(alpha, "inside.link"));
	await symlink(secret, join(alpha, "outside.link"));
	await symlink(root, join(alpha, "outside-dir.link"));

	const zip = await drain(await archive("alpha"));
	// The outside file's bytes never enter the archive (SPEC.md §24.6).
	expect(zip.includes("TOP-SECRET-OUTSIDE")).toBe(false);
	expect(await entries(zip)).toEqual([
		"alpha/",
		"alpha/file.txt",
		"alpha/inside.link",
		"alpha/outside-dir.link",
		"alpha/outside.link",
	]);
	const out = join(root, "x");
	await run("unzip", ["-q", join(root, "out.zip"), "-d", out]);
	expect(await readlink(join(out, "alpha", "inside.link"))).toBe("file.txt");
	expect(await readlink(join(out, "alpha", "outside.link"))).toBe(secret);
	expect(await readlink(join(out, "alpha", "outside-dir.link"))).toBe(root);
});

test("a selected symlink is stored as the link itself", async () => {
	const alpha = join(projects, "alpha");
	await mkdir(alpha);
	await writeFile(join(root, "secret.txt"), "TOP-SECRET-OUTSIDE\n");
	await writeFile(join(alpha, "a.txt"), "a\n");
	await symlink(join(root, "secret.txt"), join(alpha, "out.link"));
	const zip = await drain(await archive("alpha", ["a.txt", "out.link"]));
	expect(zip.includes("TOP-SECRET-OUTSIDE")).toBe(false);
	expect(await entries(zip)).toEqual(["a.txt", "out.link"]);
});

test("a file that changes size mid-download fails the stream instead of ending it", async () => {
	const alpha = join(projects, "alpha");
	await mkdir(alpha);
	// The large first file holds the stream back, so the second is read only later.
	await writeFile(join(alpha, "a.bin"), randomBytes(8 * 1024 * 1024));
	const grows = join(alpha, "grows.txt");
	await writeFile(grows, "short\n");
	// archiveProjectPaths returns after its size check has read grows.txt, so
	// the next lstat of it is the zip walk recording the size it will check
	// against. The walk needs several file system round trips to get there,
	// so it cannot have read grows.txt before this waiter is set.
	const stream = await archive("alpha");
	await nextLstat("grows.txt");
	await appendFile(grows, "x".repeat(10_000));
	await expect(drain(stream)).rejects.toThrow(/unexpected number of bytes/);
});

test("aborting the signal fails the stream and stops the walk", async () => {
	const alpha = join(projects, "alpha");
	await mkdir(alpha);
	for (let i = 0; i < 50; i++)
		await writeFile(join(alpha, `f${i}`), "x".repeat(50_000));
	const controller = new AbortController();
	const stream = await archive("alpha", [], controller.signal);
	stream.once("data", () => controller.abort());
	await expect(drain(stream)).rejects.toThrow(/aborted/);
	expect(stream.destroyed).toBe(true);
});

test("over HTTP, the zip's first bytes arrive and a failure mid-stream aborts the response", async () => {
	const homeDir = join(root, "home");
	const project = join(homeDir, "projects", "alpha");
	await mkdir(project, { recursive: true });
	await writeFile(join(project, "a.bin"), randomBytes(8 * 1024 * 1024));
	await writeFile(join(project, "b.txt"), "short\n");
	const tokenPath = join(homeDir, "agent.token");
	await writeFile(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
	const app = buildServer({ tmuxSocketName: "portikus-test", tokenPath, homeDir });
	const address = await app.listen({ host: "127.0.0.1", port: 0 });
	try {
		const ok = await fetch(`${address}/projects/alpha/archive`, {
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-type")).toContain("application/zip");
		expect(await entries(Buffer.from(await ok.arrayBuffer()))).toEqual([
			"alpha/",
			"alpha/a.bin",
			"alpha/b.txt",
		]);

		// The request reads b.txt's size twice: the size check before the
		// headers, then the zip walk recording the size it will check against.
		// Growing it after the second read is a change mid-stream.
		const recorded = nextLstat("b.txt", 2);
		const response = await fetch(`${address}/projects/alpha/archive`, {
			headers: { authorization: `Bearer ${TOKEN}` },
		});
		expect(response.status).toBe(200);
		await recorded;
		await appendFile(join(project, "b.txt"), "x".repeat(10_000));
		await expect(response.arrayBuffer()).rejects.toThrow();
	} finally {
		await app.close();
	}
});
