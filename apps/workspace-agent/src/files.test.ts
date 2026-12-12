import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
	type FileHandle,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile as readFileFs,
	readlink,
	rm,
	stat,
	symlink,
	truncate,
	writeFile as writeFileFs,
} from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import {
	MAX_DOWNLOAD_BYTES,
	MAX_EDITOR_FILE_BYTES,
	MAX_TREE_ENTRIES,
	MAX_UPLOAD_BYTES,
} from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { writeFile as writeFileLib } from "./files.js";
import { buildServer } from "./server.js";

const run = promisify(execFile);

const TOKEN = "b".repeat(64);

let app: FastifyInstance;
let homeDir: string;
let projectsRoot: string;
let project: string;

async function available(command: string, args: string[]): Promise<boolean> {
	try {
		await run(command, args);
		return true;
	} catch {
		return false;
	}
}

const haveZip = (await available("zip", ["-v"])) && (await available("unzip", ["-v"]));
const haveMkfifo = await available("mkfifo", ["--version"]);

function auth() {
	return { authorization: `Bearer ${TOKEN}` };
}

function sha256(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-files-"));
	projectsRoot = join(homeDir, "projects");
	const tokenPath = join(homeDir, "agent.token");
	await writeFileFs(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
	app = buildServer({ tmuxSocketName: "portikus-test", tokenPath, homeDir });
	await app.ready();
});

afterAll(async () => {
	await app.close();
	await rm(homeDir, { recursive: true, force: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

beforeEach(async () => {
	await rm(projectsRoot, { recursive: true, force: true });
	project = join(projectsRoot, "alpha");
	await mkdir(project, { recursive: true });
	await mkdir(join(projectsRoot, "beta"), { recursive: true });
	await writeFileFs(join(projectsRoot, "beta", "secret.txt"), "sibling");
	await writeFileFs(join(homeDir, "outside.txt"), "outside");
});

function tree(path: string) {
	return app.inject({
		method: "GET",
		url: `/projects/alpha/tree?path=${encodeURIComponent(path)}`,
		headers: auth(),
	});
}

function readFile(path: string, query = "") {
	return app.inject({
		method: "GET",
		url: `/projects/alpha/file?path=${encodeURIComponent(path)}${query}`,
		headers: auth(),
	});
}

function writeFile(
	path: string,
	body: string | Buffer,
	headers: Record<string, string>,
) {
	return app.inject({
		method: "PUT",
		url: `/projects/alpha/file?path=${encodeURIComponent(path)}`,
		headers: { ...auth(), "content-type": "text/plain", ...headers },
		payload: body,
	});
}

function deleteFile(path: string) {
	return app.inject({
		method: "DELETE",
		url: `/projects/alpha/file?path=${encodeURIComponent(path)}`,
		headers: auth(),
	});
}

// --- SPEC.md §24.6: every escape fails closed -----------------------------

const ESCAPES: Array<[string, string]> = [
	["a .. segment", "../beta/secret.txt"],
	["a nested .. segment", "sub/../../beta/secret.txt"],
	["an absolute path", "/etc/passwd"],
	["a backslash", "sub\\..\\..\\beta"],
	["a . segment", "./notes.txt"],
];

for (const [name, path] of ESCAPES) {
	test(`reading refuses ${name}`, async () => {
		const response = await readFile(path);
		expect(response.statusCode).toBe(400);
		expect(response.json().error.code).toBe("PATH_INVALID");
	});

	test(`writing refuses ${name}`, async () => {
		const response = await writeFile(path, "x", { "if-none-match": "*" });
		expect(response.statusCode).toBe(400);
		expect(response.json().error.code).toBe("PATH_INVALID");
	});
}

test("a NUL byte in the path is refused", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/alpha/file?path=notes%00.txt",
		headers: auth(),
	});
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("PATH_INVALID");
});

test("a symlink pointing outside the projects directory is refused", async () => {
	await symlink(join(homeDir, "outside.txt"), join(project, "escape.txt"));

	expect((await readFile("escape.txt")).json().error.code).toBe("PATH_INVALID");
	expect(
		(await writeFile("escape.txt", "x", { "if-match": sha256("outside") })).json().error
			.code,
	).toBe("PATH_INVALID");
	// The target is still there: nothing followed the link.
	expect(await readFileFs(join(homeDir, "outside.txt"), "utf8")).toBe("outside");
});

test("a symlink pointing at a sibling project is refused", async () => {
	await symlink(join(projectsRoot, "beta", "secret.txt"), join(project, "peek.txt"));
	const response = await readFile("peek.txt");
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("PATH_INVALID");
});

test("a symlinked directory in the middle of the path is refused", async () => {
	await symlink(join(projectsRoot, "beta"), join(project, "link"));
	const response = await readFile("link/secret.txt");
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("PATH_INVALID");
});

// --- SPEC.md §5.2: a shared read never follows or lists a symlink --------

/** A link with an innocent name to `.env`, and a directory link into `.git`. */
async function plantSecretLinks(): Promise<void> {
	await writeFileFs(join(project, ".env"), "SECRET=hunter2\n");
	await mkdir(join(project, ".git"));
	await writeFileFs(join(project, ".git", "config"), "[remote] token\n");
	await writeFileFs(join(project, "readme.md"), "hello\n");
	await symlink(".env", join(project, "notes.txt"));
	await symlink(".git", join(project, "docs"));
}

test("a shared read refuses a symlink to .env as a missing file", async () => {
	await plantSecretLinks();
	for (const query of ["&nolinks=1", "&nolinks=1&download=1"]) {
		const response = await readFile("notes.txt", query);
		expect(response.statusCode).toBe(404);
		expect(response.json().error.code).toBe("FILE_NOT_FOUND");
		expect(response.body).not.toContain("hunter2");
	}
	expect((await readFile("readme.md", "&nolinks=1")).body).toBe("hello\n");
});

test("a shared read refuses a path through a symlinked directory into .git", async () => {
	await plantSecretLinks();
	const file = await readFile("docs/config", "&nolinks=1");
	expect(file.statusCode).toBe(404);
	expect(file.body).not.toContain("token");
	const listing = await app.inject({
		method: "GET",
		url: "/projects/alpha/tree?path=docs&nolinks=1",
		headers: auth(),
	});
	expect(listing.statusCode).toBe(404);
});

test("a shared listing leaves symlinks out", async () => {
	await plantSecretLinks();
	const response = await app.inject({
		method: "GET",
		url: "/projects/alpha/tree?path=&nolinks=1",
		headers: auth(),
	});
	const names = response.json().entries.map((entry: { name: string }) => entry.name);
	expect(names).toContain("readme.md");
	expect(names).not.toContain("notes.txt");
	expect(names).not.toContain("docs");
});

test("the owner's reads still follow a symlink inside the project", async () => {
	await plantSecretLinks();
	expect((await readFile("notes.txt")).body).toBe("SECRET=hunter2\n");
	expect((await readFile("docs/config")).body).toBe("[remote] token\n");
	const names = (await tree(""))
		.json()
		.entries.map((entry: { name: string }) => entry.name);
	expect(names).toEqual(expect.arrayContaining(["notes.txt", "docs"]));
});

test("a move whose target escapes, or already exists, is refused", async () => {
	await writeFileFs(join(project, "a.txt"), "a");
	await writeFileFs(join(project, "b.txt"), "b");

	const escaping = await app.inject({
		method: "POST",
		url: "/projects/alpha/move",
		headers: auth(),
		payload: { from: "a.txt", to: "../beta/stolen.txt" },
	});
	expect(escaping.statusCode).toBe(400);
	expect(escaping.json().error.code).toBe("PATH_INVALID");

	const existing = await app.inject({
		method: "POST",
		url: "/projects/alpha/move",
		headers: auth(),
		payload: { from: "a.txt", to: "b.txt" },
	});
	expect(existing.statusCode).toBe(409);
	expect(existing.json().error.code).toBe("FILE_EXISTS");
	expect(await readFileFs(join(project, "b.txt"), "utf8")).toBe("b");
});

// --- Reads ----------------------------------------------------------------

test("a text file comes back with its etag and content type", async () => {
	await writeFileFs(join(project, "notes.txt"), "hello");
	const response = await readFile("notes.txt");
	expect(response.statusCode).toBe(200);
	expect(response.body).toBe("hello");
	expect(response.headers.etag).toBe(sha256("hello"));
	expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
});

test("a NUL byte in the first 8 KiB makes the file binary", async () => {
	await writeFileFs(join(project, "blob.bin"), Buffer.from([1, 2, 0, 3]));
	const response = await readFile("blob.bin");
	expect(response.headers["content-type"]).toBe("application/octet-stream");
});

test("a file past the editor limit is refused unless it is a download", async () => {
	const big = Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61);
	await writeFileFs(join(project, "big.txt"), big);

	const editor = await readFile("big.txt");
	expect(editor.statusCode).toBe(413);
	expect(editor.json().error.code).toBe("FILE_TOO_LARGE");

	const download = await readFile("big.txt", "&download=1");
	expect(download.statusCode).toBe(200);
	expect(download.rawPayload.length).toBe(big.length);
	expect(download.headers["content-disposition"]).toBe(
		"attachment; filename=\"big.txt\"; filename*=UTF-8''big.txt",
	);
});

test("a file past the download cap is refused before any byte is sent", async () => {
	// A sparse file has the apparent size without using the disk.
	await writeFileFs(join(project, "huge.bin"), "");
	await truncate(join(project, "huge.bin"), MAX_DOWNLOAD_BYTES + 1);
	const download = await readFile("huge.bin", "&download=1");
	expect(download.statusCode).toBe(413);
	expect(download.json().error.code).toBe("FILE_TOO_LARGE");
});

test("reading a directory is a bad request and a missing file is a 404", async () => {
	await mkdir(join(project, "src"));
	expect((await readFile("src")).statusCode).toBe(400);
	const missing = await readFile("nope.txt");
	expect(missing.statusCode).toBe(404);
	expect(missing.json().error.code).toBe("FILE_NOT_FOUND");
});

// --- Writes ---------------------------------------------------------------

test("a create over an existing file is a conflict", async () => {
	const created = await writeFile("notes.txt", "hello", { "if-none-match": "*" });
	expect(created.statusCode).toBe(200);
	expect(created.json()).toEqual({ etag: sha256("hello"), size: 5 });

	const again = await writeFile("notes.txt", "other", { "if-none-match": "*" });
	expect(again.statusCode).toBe(409);
	expect(again.json().error.code).toBe("FILE_EXISTS");
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("hello");
});

test("a stale etag is a 412 that carries the current etag", async () => {
	await writeFileFs(join(project, "notes.txt"), "current");
	const response = await writeFile("notes.txt", "stale write", {
		"if-match": `"${sha256("old")}"`,
	});
	expect(response.statusCode).toBe(412);
	expect(response.json().error.code).toBe("FILE_CHANGED");
	expect(response.headers.etag).toBe(sha256("current"));
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("current");
});

test("a matching etag writes and returns the new etag", async () => {
	await writeFileFs(join(project, "notes.txt"), "one");
	const response = await writeFile("notes.txt", "two", { "if-match": sha256("one") });
	expect(response.statusCode).toBe(200);
	expect(response.headers.etag).toBe(sha256("two"));
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("two");
});

test("a write needs exactly one condition", async () => {
	const none = await writeFile("notes.txt", "x", {});
	expect(none.statusCode).toBe(400);
	const both = await writeFile("notes.txt", "x", {
		"if-match": sha256("x"),
		"if-none-match": "*",
	});
	expect(both.statusCode).toBe(400);
});

test("an editor write past the limit is refused and leaves nothing behind", async () => {
	const body = Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61);
	const response = await writeFile("big.txt", body, { "if-none-match": "*" });
	expect(response.statusCode).toBe(413);
	expect(response.json().error.code).toBe("FILE_TOO_LARGE");
	expect(await readdir(project)).not.toContain("big.txt");
});

test("an upload past the editor limit is accepted", async () => {
	const body = Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61);
	const response = await app.inject({
		method: "PUT",
		url: "/projects/alpha/file?path=upload.bin",
		headers: {
			...auth(),
			"content-type": "application/octet-stream",
			"if-none-match": "*",
		},
		payload: body,
	});
	expect(response.statusCode).toBe(200);
	expect(response.json().size).toBe(body.length);
});

// --- Tree, mkdir, delete --------------------------------------------------

test("directories sort before files and symlinks report themselves", async () => {
	await mkdir(join(project, "zeta"));
	await mkdir(join(project, "alpha-dir"));
	await writeFileFs(join(project, "a.txt"), "a");
	await writeFileFs(join(project, "b.txt"), "b");
	await symlink(join(homeDir, "outside.txt"), join(project, "link"));

	const response = await tree("");
	expect(response.statusCode).toBe(200);
	const body = response.json();
	expect(body.truncated).toBe(false);
	expect(body.entries.map((entry: { name: string }) => entry.name)).toEqual([
		"alpha-dir",
		"zeta",
		"a.txt",
		"b.txt",
		"link",
	]);
	expect(
		body.entries.find((entry: { name: string }) => entry.name === "link").type,
	).toBe("symlink");
});

test("a directory past the cap is truncated", async () => {
	const many = join(project, "many");
	await mkdir(many);
	await Promise.all(
		Array.from({ length: MAX_TREE_ENTRIES + 1 }, (_, index) =>
			writeFileFs(join(many, `f${String(index).padStart(5, "0")}.txt`), ""),
		),
	);
	await mkdir(join(many, "zdir"));
	const body = (await tree("many")).json();
	expect(body.entries).toHaveLength(MAX_TREE_ENTRIES);
	expect(body.truncated).toBe(true);
	// Directories sort first, so the page ends one file short of the last.
	expect(body.next).toBe(`f/f${String(MAX_TREE_ENTRIES - 2).padStart(5, "0")}.txt`);

	// The next page carries on after that name, and is the last.
	const rest = (
		await app.inject({
			method: "GET",
			url: `/projects/alpha/tree?path=many&after=${encodeURIComponent(body.next)}`,
			headers: auth(),
		})
	).json();
	expect(rest.entries.map((entry: { name: string }) => entry.name)).toEqual([
		`f${String(MAX_TREE_ENTRIES - 1).padStart(5, "0")}.txt`,
		`f${String(MAX_TREE_ENTRIES).padStart(5, "0")}.txt`,
	]);
	expect(rest.truncated).toBe(false);
	expect(rest.next).toBeUndefined();
});

test("a page token on a name that sorts equal to another skips neither", async () => {
	const twins = join(project, "twins");
	await mkdir(twins);
	// Precomposed and decomposed é: different names the collator ranks equal.
	const names = ["\u00e9", "e\u0301"];
	for (const name of names) await writeFileFs(join(twins, name), "");
	const first = (await tree("twins")).json();
	expect(first.entries).toHaveLength(2);
	for (const [index, entry] of first.entries.entries()) {
		const rest = (
			await app.inject({
				method: "GET",
				url: `/projects/alpha/tree?path=twins&after=${encodeURIComponent(`f/${entry.name}`)}`,
				headers: auth(),
			})
		).json();
		expect(rest.entries.map((e: { name: string }) => e.name)).toEqual(
			first.entries.slice(index + 1).map((e: { name: string }) => e.name),
		);
	}
});

test("a malformed listing token is refused", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/alpha/tree?path=&after=x%2F..",
		headers: auth(),
	});
	expect(response.statusCode).toBe(400);
});

test("mkdir creates a directory and refuses a name already taken", async () => {
	const created = await app.inject({
		method: "POST",
		url: "/projects/alpha/mkdir",
		headers: auth(),
		payload: { path: "src/inner" },
	});
	// The parent does not exist yet, so this fails.
	expect(created.statusCode).toBe(404);

	await app.inject({
		method: "POST",
		url: "/projects/alpha/mkdir",
		headers: auth(),
		payload: { path: "src" },
	});
	expect(await readdir(project)).toContain("src");

	const again = await app.inject({
		method: "POST",
		url: "/projects/alpha/mkdir",
		headers: auth(),
		payload: { path: "src" },
	});
	expect(again.statusCode).toBe(409);
});

test("delete removes a file and a directory tree", async () => {
	await writeFileFs(join(project, "a.txt"), "a");
	await mkdir(join(project, "src", "deep"), { recursive: true });
	await writeFileFs(join(project, "src", "deep", "b.txt"), "b");

	expect((await deleteFile("a.txt")).statusCode).toBe(204);
	expect((await deleteFile("src")).statusCode).toBe(204);
	expect(await readdir(project)).toEqual([]);
});

test("deleting with no path cannot remove the project itself", async () => {
	const response = await deleteFile("");
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("PATH_INVALID");
	expect(await readdir(projectsRoot)).toContain("alpha");
});

test("move with replace overwrites a file but never a directory", async () => {
	await writeFileFs(join(project, "a.txt"), "new");
	await writeFileFs(join(project, "b.txt"), "old");
	await mkdir(join(project, "dir"));
	await mkdir(join(project, "other"));
	const move = (payload: object) =>
		app.inject({
			method: "POST",
			url: "/projects/alpha/move",
			headers: auth(),
			payload,
		});

	const fileOnFile = await move({ from: "a.txt", to: "b.txt", replace: true });
	expect(fileOnFile.statusCode).toBe(204);
	expect(await readFileFs(join(project, "b.txt"), "utf8")).toBe("new");

	const fileOnDir = await move({ from: "b.txt", to: "dir", replace: true });
	expect(fileOnDir.statusCode).toBe(409);
	expect(fileOnDir.json().error.code).toBe("DIRECTORY_EXISTS");
	const dirOnDir = await move({ from: "other", to: "dir", replace: true });
	expect(dirOnDir.statusCode).toBe(409);
	expect(dirOnDir.json().error.code).toBe("DIRECTORY_EXISTS");
	const dirOnFile = await move({ from: "other", to: "b.txt" });
	expect(dirOnFile.json().error.code).toBe("FILE_EXISTS");
	expect((await stat(join(project, "other"))).isDirectory()).toBe(true);
});

test("two moves to one new name at once: one lands, the other is refused (SPEC.md §11.2)", async () => {
	for (let round = 0; round < 5; round++) {
		await writeFileFs(join(project, "race-a.txt"), "a");
		await writeFileFs(join(project, "race-b.txt"), "b");
		const move = (from: string) =>
			app.inject({
				method: "POST",
				url: "/projects/alpha/move",
				headers: auth(),
				payload: { from, to: "race-c.txt" },
			});
		const results = await Promise.all([move("race-a.txt"), move("race-b.txt")]);
		expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409]);
		const loser = results[0]?.statusCode === 409 ? "race-a.txt" : "race-b.txt";
		const winner = loser === "race-a.txt" ? "b" : "a";
		expect(await readFileFs(join(project, "race-c.txt"), "utf8")).toBe(winner);
		expect(await readFileFs(join(project, loser), "utf8")).toBe(loser.slice(5, 6));
		await rm(join(project, "race-c.txt"));
		await rm(join(project, loser));
	}
});

test("move renames within the project", async () => {
	await writeFileFs(join(project, "a.txt"), "a");
	const response = await app.inject({
		method: "POST",
		url: "/projects/alpha/move",
		headers: auth(),
		payload: { from: "a.txt", to: "b.txt" },
	});
	expect(response.statusCode).toBe(204);
	expect(await readFileFs(join(project, "b.txt"), "utf8")).toBe("a");
});

// --- Archive --------------------------------------------------------------

test.skipIf(!haveZip)(
	"a subdirectory archive is named after that directory",
	async () => {
		await mkdir(join(project, "src"));
		await writeFileFs(join(project, "src", "main.ts"), "hi");
		await writeFileFs(join(project, "top.txt"), "top");

		const response = await app.inject({
			method: "GET",
			url: "/projects/alpha/archive?path=src",
			headers: auth(),
		});
		expect(response.statusCode).toBe(200);
		const zipPath = join(homeDir, "sub.zip");
		await writeFileFs(zipPath, response.rawPayload);
		const { stdout } = await run("unzip", ["-Z1", zipPath]);
		const names = stdout.trim().split("\n").sort();
		expect(names).toEqual(["src/", "src/main.ts"]);
		await rm(zipPath, { force: true });
	},
);

test("an archive of a path that escapes is refused", async () => {
	const response = await app.inject({
		method: "GET",
		url: "/projects/alpha/archive?path=..%2Fbeta",
		headers: auth(),
	});
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("PATH_INVALID");
});

// --- SPEC.md §24.6: writes never follow a final symlink -------------------

async function tempLeftovers(dir: string): Promise<string[]> {
	return (await readdir(dir)).filter((name) => name.includes(".portikus-"));
}

test("a create through a dangling symlink cannot write outside the project", async () => {
	await symlink(join(homeDir, "gone.txt"), join(project, "evil.txt"));
	const response = await writeFile("evil.txt", "pwned", { "if-none-match": "*" });
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("PATH_INVALID");
	await expect(readFileFs(join(homeDir, "gone.txt"), "utf8")).rejects.toThrow();
	expect(await tempLeftovers(project)).toEqual([]);
});

test("an over-cap write through a symlink leaves the outside file alone", async () => {
	await symlink(join(homeDir, "outside.txt"), join(project, "evil.txt"));
	const body = Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61);
	const response = await writeFile("evil.txt", body, { "if-none-match": "*" });
	expect(response.statusCode).toBe(400);
	expect(await readFileFs(join(homeDir, "outside.txt"), "utf8")).toBe("outside");
	expect(await tempLeftovers(project)).toEqual([]);
});

// --- SPEC.md §13.5: a failed save never loses the file --------------------

test("an over-cap write leaves the existing file intact", async () => {
	await writeFileFs(join(project, "notes.txt"), "keep me");
	const body = Buffer.alloc(3 * 1024 * 1024, 0x61);
	const response = await writeFile("notes.txt", body, {
		"if-match": sha256("keep me"),
	});
	expect(response.statusCode).toBe(413);
	expect(response.json().error.code).toBe("FILE_TOO_LARGE");
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("keep me");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("a body stream that fails mid-write leaves the existing file intact", async () => {
	await writeFileFs(join(project, "notes.txt"), "keep me");
	const failing = new Readable({
		read() {
			this.push("part");
			this.destroy(new Error("the client went away"));
		},
	});
	await expect(
		writeFileLib(homeDir, "alpha", "notes.txt", failing, {
			ifMatch: sha256("keep me"),
		}),
	).rejects.toThrow();
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("keep me");
	expect(await tempLeftovers(project)).toEqual([]);
});

/**
 * Make `handle.write` report fewer bytes than it was given, as a full disk or
 * quota does: `pick(call, remaining)` is how many of the `remaining` bytes
 * each call (counted from 1) really writes. 0 writes nothing.
 */
async function shortenWrites(pick: (call: number, remaining: number) => number) {
	const probe = await open(join(homeDir, "agent.token"));
	await probe.close();
	const proto = Object.getPrototypeOf(probe) as FileHandle;
	const realWrite = proto.write as (
		this: FileHandle,
		...args: unknown[]
	) => Promise<{ bytesWritten: number; buffer: Buffer }>;
	let call = 0;
	vi.spyOn(proto, "write").mockImplementation(async function (
		this: FileHandle,
		...args: unknown[]
	) {
		call += 1;
		const buffer = args[0] as Buffer;
		const position = typeof args[1] === "number" ? args[1] : 0;
		const remaining = buffer.length - position;
		const length = Math.min(pick(call, remaining), remaining);
		return realWrite.apply(this, [buffer, position, length, null]);
	} as FileHandle["write"]);
}

test("a short write never replaces the file: STORAGE_FULL, original kept, temp removed", async () => {
	await writeFileFs(join(project, "notes.txt"), "keep me");
	await shortenWrites(() => 0);
	const response = await writeFile("notes.txt", "x".repeat(4096), {
		"if-match": sha256("keep me"),
	});
	expect(response.statusCode).toBe(507);
	expect(response.json().error.code).toBe("STORAGE_FULL");
	vi.restoreAllMocks();
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("keep me");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("a write that stalls partway is STORAGE_FULL, not a truncated file", async () => {
	await writeFileFs(join(project, "notes.txt"), "keep me");
	await shortenWrites((call, remaining) =>
		call === 1 ? Math.floor(remaining / 2) : 0,
	);
	const response = await writeFile("notes.txt", "y".repeat(4096), {
		"if-match": sha256("keep me"),
	});
	expect(response.statusCode).toBe(507);
	expect(response.json().error.code).toBe("STORAGE_FULL");
	vi.restoreAllMocks();
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("keep me");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("short writes that keep making progress still save the whole file", async () => {
	await shortenWrites(() => 1000);
	const body = "z".repeat(4096);
	const response = await writeFile("notes.txt", body, { "if-none-match": "*" });
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({ etag: sha256(body), size: 4096 });
	vi.restoreAllMocks();
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe(body);
	expect(await tempLeftovers(project)).toEqual([]);
});

test("If-Match: * replaces any existing file, and only an existing one", async () => {
	await writeFileFs(join(project, "notes.txt"), "old");
	const replaced = await writeFile("notes.txt", "new", { "if-match": "*" });
	expect(replaced.statusCode).toBe(200);
	expect(await readFileFs(join(project, "notes.txt"), "utf8")).toBe("new");

	const missing = await writeFile("gone.txt", "new", { "if-match": "*" });
	expect(missing.statusCode).toBe(404);
	expect(missing.json().error.code).toBe("FILE_NOT_FOUND");
});

test("a write keeps the existing file's mode", async () => {
	const script = join(project, "run.sh");
	await writeFileFs(script, "old", { mode: 0o755 });
	const response = await writeFile("run.sh", "new", { "if-match": sha256("old") });
	expect(response.statusCode).toBe(200);
	expect((await stat(script)).mode & 0o777).toBe(0o755);
});

// --- Content types and body limits ----------------------------------------

test("a JSON content type is written as raw bytes", async () => {
	const payload = '{"emoji":"héllo ☃"}';
	const response = await writeFile("data.json", payload, {
		"content-type": "application/json",
		"if-none-match": "*",
	});
	expect(response.statusCode).toBe(200);
	expect(response.json().size).toBe(Buffer.byteLength(payload));
	expect(await readFileFs(join(project, "data.json"), "utf8")).toBe(payload);
});

test("a text/plain charset content type is written as raw bytes", async () => {
	const payload = "naïve ☃ snowman";
	const response = await writeFile("note.txt", payload, {
		"content-type": "text/plain; charset=utf-8",
		"if-none-match": "*",
	});
	expect(response.statusCode).toBe(200);
	expect(response.json().size).toBe(Buffer.byteLength(payload));
	expect(await readFileFs(join(project, "note.txt"), "utf8")).toBe(payload);
});

test("a huge JSON body to mkdir is refused by the body limit", async () => {
	const response = await app.inject({
		method: "POST",
		url: "/projects/alpha/mkdir",
		headers: { ...auth(), "content-type": "application/json" },
		payload: JSON.stringify({ path: "a".repeat(3 * 1024 * 1024) }),
	});
	expect(response.statusCode).toBe(413);
});

// --- Download names and listing -------------------------------------------

test("a download name drops control characters and carries an encoded form", async () => {
	const name = "bad\r\nname ☃.txt";
	await writeFileFs(join(project, name), "hi");
	const response = await readFile(name, "&download=1");
	expect(response.statusCode).toBe(200);
	const disposition = response.headers["content-disposition"] as string;
	expect(disposition).not.toMatch(/[\r\n]/);
	expect(disposition).toContain('filename="badname _.txt"');
	expect(disposition).toContain("filename*=UTF-8''bad");
	expect(disposition).toContain("%E2%98%83");
});

// --- SPEC.md §13.5: a create never overwrites what appeared meanwhile ------

test("a create whose target appears during the upload is a conflict", async () => {
	const target = join(project, "race.txt");
	const body = new Readable({
		read() {
			// The file lands after the existence check and before the link.
			writeFileSync(target, "winner");
			this.push("loser");
			this.push(null);
		},
	});
	await expect(
		writeFileLib(homeDir, "alpha", "race.txt", body, { ifNoneMatch: true }),
	).rejects.toMatchObject({ code: "FILE_EXISTS" });
	expect(await readFileFs(target, "utf8")).toBe("winner");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("a name of 240 characters can still be written", async () => {
	const name = `${"n".repeat(236)}.txt`;
	const response = await writeFile(name, "hi", { "if-none-match": "*" });
	expect(response.statusCode).toBe(200);
	expect(await readFileFs(join(project, name), "utf8")).toBe("hi");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("an upload past the upload cap is refused and leaves nothing behind", async () => {
	let sent = 0;
	const body = new Readable({
		read() {
			if (sent > MAX_UPLOAD_BYTES) {
				this.push(null);
				return;
			}
			sent += 1024 * 1024;
			this.push(Buffer.alloc(1024 * 1024, 0x61));
		},
	});
	await expect(
		writeFileLib(homeDir, "alpha", "huge.bin", body, {
			ifNoneMatch: true,
			upload: true,
		}),
	).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
	expect(await readdir(project)).not.toContain("huge.bin");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("an upload is allowed past the editor cap by the query flag alone", async () => {
	const body = Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61);
	const response = await app.inject({
		method: "PUT",
		url: "/projects/alpha/file?path=upload.bin&upload=1",
		headers: { ...auth(), "content-type": "text/plain", "if-none-match": "*" },
		payload: body,
	});
	expect(response.statusCode).toBe(200);
	expect(response.json().size).toBe(body.length);
});

// --- SPEC.md §24.6: a symlink can be removed, never followed --------------

test("a symlink out of the project is deleted as a link", async () => {
	await symlink(join(homeDir, "outside.txt"), join(project, "escape.txt"));
	expect((await deleteFile("escape.txt")).statusCode).toBe(204);
	expect(await readdir(project)).toEqual([]);
	expect(await readFileFs(join(homeDir, "outside.txt"), "utf8")).toBe("outside");
});

test("a link to a system file is deleted without touching that file", async () => {
	await symlink("/etc/passwd", join(project, "passwd"));
	expect((await deleteFile("passwd")).statusCode).toBe(204);
	expect(await readdir(project)).toEqual([]);
	expect((await stat("/etc/passwd")).isFile()).toBe(true);
});

test("a dangling symlink can be deleted and renamed", async () => {
	await symlink(join(homeDir, "gone.txt"), join(project, "dangling"));
	const moved = await app.inject({
		method: "POST",
		url: "/projects/alpha/move",
		headers: auth(),
		payload: { from: "dangling", to: "moved" },
	});
	expect(moved.statusCode).toBe(204);
	// The link moved as a link: it still points where it did, still dangling.
	expect(await readlink(join(project, "moved"))).toBe(join(homeDir, "gone.txt"));

	expect((await deleteFile("moved")).statusCode).toBe(204);
	expect(await readdir(project)).toEqual([]);
});

test("a write through a symlink says the name is a symbolic link", async () => {
	await symlink(join(homeDir, "outside.txt"), join(project, "escape.txt"));
	const response = await writeFile("escape.txt", "x", { "if-none-match": "*" });
	expect(response.statusCode).toBe(400);
	expect(response.json().error.message).toBe("that name is a symbolic link");
});

// --- SPEC.md §11.2: odd files and impossible moves ------------------------

test.skipIf(!haveMkfifo)("reading a FIFO is refused rather than hanging", async () => {
	await run("mkfifo", [join(project, "pipe")]);
	const response = await readFile("pipe");
	expect(response.statusCode).toBe(400);
	expect(response.json().error.message).toBe("not a regular file");
});

test("a directory cannot be moved into itself", async () => {
	await mkdir(join(project, "src"));
	const response = await app.inject({
		method: "POST",
		url: "/projects/alpha/move",
		headers: auth(),
		payload: { from: "src", to: "src/inner" },
	});
	expect(response.statusCode).toBe(400);
	expect(response.json().error.code).toBe("BAD_REQUEST");
});

test("a download carries a matching length and no etag", async () => {
	await writeFileFs(join(project, "notes.txt"), "hello");
	const response = await readFile("notes.txt", "&download=1");
	expect(response.statusCode).toBe(200);
	expect(response.headers.etag).toBeUndefined();
	expect(response.headers["content-length"]).toBe("5");
	expect(response.body).toBe("hello");
});

// --- SPEC.md §13.5: a streaming client is answered, not reset -------------

async function withListeningAgent<T>(body: (base: string) => Promise<T>): Promise<T> {
	const server = buildServer({
		tmuxSocketName: "portikus-test",
		tokenPath: join(homeDir, "agent.token"),
		homeDir,
	});
	await server.listen({ host: "127.0.0.1", port: 0 });
	const address = server.server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	try {
		return await body(`http://127.0.0.1:${port}`);
	} finally {
		await server.close();
	}
}

/** A body with no Content-Length that keeps producing 1 MiB chunks. */
function chunkedBody(chunks: number, onChunk?: (index: number) => void) {
	let sent = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (sent >= chunks) {
				controller.close();
				return;
			}
			onChunk?.(sent);
			sent += 1;
			controller.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
		},
	});
}

test("a streaming write past the cap gets a 413, not a reset", async () => {
	await withListeningAgent(async (base) => {
		const response = await fetch(`${base}/projects/alpha/file?path=big.txt`, {
			method: "PUT",
			headers: {
				...auth(),
				"content-type": "text/plain",
				"if-none-match": "*",
			},
			body: chunkedBody(8),
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		expect(response.status).toBe(413);
		const failure = (await response.json()) as { error: { code: string } };
		expect(failure.error.code).toBe("FILE_TOO_LARGE");
	});
	expect(await readdir(project)).not.toContain("big.txt");
	expect(await tempLeftovers(project)).toEqual([]);
});

test("a write past the cap is never answered with a reset, even while the body still arrives", async () => {
	// A socket closed with unread bytes makes the kernel send a reset, which
	// discards any of the 413 not yet sent; on a busy machine fetch then saw
	// ECONNRESET. A raw client sees the reset itself, on every run.
	await withListeningAgent(async (base) => {
		const { hostname, port } = new URL(base);
		const socket = connect(Number(port), hostname);
		const chunk = Buffer.alloc(256 * 1024, 0x61);
		const errors: string[] = [];
		let response = "";
		let answered = false;
		socket.on("error", (error: NodeJS.ErrnoException) => errors.push(error.code ?? ""));
		socket.on("data", (data) => {
			response += data.toString();
			if (answered) return;
			answered = true;
			// Finish the body the way a client does that has heard the answer.
			socket.end("0\r\n\r\n");
		});
		socket.write(
			`PUT /projects/alpha/file?path=big.txt HTTP/1.1\r\nhost: ${hostname}\r\n` +
				`authorization: ${auth().authorization}\r\ncontent-type: text/plain\r\n` +
				"if-none-match: *\r\ntransfer-encoding: chunked\r\n\r\n",
		);
		// Keep the body coming until the answer arrives, as a slow reader would.
		const sendChunk = () => {
			if (answered || socket.destroyed) return;
			socket.write(`${chunk.length.toString(16)}\r\n`);
			socket.write(chunk);
			if (socket.write("\r\n")) setImmediate(sendChunk);
			else socket.once("drain", sendChunk);
		};
		sendChunk();
		await new Promise((resolve) => socket.once("close", resolve));
		expect(response).toMatch(/^HTTP\/1\.1 413 /);
		expect(response).toContain("FILE_TOO_LARGE");
		expect(errors).toEqual([]);
	});
	expect(await readdir(project)).not.toContain("big.txt");
});

test("a streaming write under the cap still succeeds", async () => {
	await withListeningAgent(async (base) => {
		const response = await fetch(`${base}/projects/alpha/file?path=ok.txt`, {
			method: "PUT",
			headers: { ...auth(), "content-type": "text/plain", "if-none-match": "*" },
			body: chunkedBody(1),
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		expect(response.status).toBe(200);
		const written = (await response.json()) as { size: number };
		expect(written.size).toBe(1024 * 1024);
	});
	expect((await stat(join(project, "ok.txt"))).size).toBe(1024 * 1024);
	expect(await tempLeftovers(project)).toEqual([]);
});

test("a client that aborts mid-stream leaves nothing behind", async () => {
	await withListeningAgent(async (base) => {
		const controller = new AbortController();
		const request = fetch(`${base}/projects/alpha/file?path=aborted.txt`, {
			method: "PUT",
			headers: { ...auth(), "content-type": "text/plain", "if-none-match": "*" },
			body: chunkedBody(2, (index) => {
				if (index === 1) controller.abort();
			}),
			signal: controller.signal,
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		await expect(request).rejects.toThrow();
		// Let the server finish tearing the half-written upload down.
		await new Promise((resolve) => setTimeout(resolve, 100));
	});
	expect(await readdir(project)).not.toContain("aborted.txt");
	expect(await tempLeftovers(project)).toEqual([]);
});
