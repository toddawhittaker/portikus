import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, type Stats } from "node:fs";
import {
	type FileHandle,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile as readFileFs,
	rm,
	writeFile as writeFileFs,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { MAX_EDITOR_FILE_BYTES } from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { writeFile as writeFileLib } from "./files.js";
import { buildServer } from "./server.js";

/**
 * Editor reads and the etag check of a save stay within the editor's byte
 * budget, and two saves from one revision cannot both win (SPEC.md §11.2,
 * §13.5, §24.2).
 */

const run = promisify(execFile);
const TOKEN = "c".repeat(64);

let app: FastifyInstance;
let homeDir: string;
let project: string;

const haveMkfifo = await run("mkfifo", ["--version"]).then(
	() => true,
	() => false,
);

function sha256(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

function request(method: "GET" | "PUT", path: string, extra: object = {}) {
	return app.inject({
		method,
		url: `/projects/alpha/file?path=${encodeURIComponent(path)}`,
		...extra,
		headers: {
			authorization: `Bearer ${TOKEN}`,
			"content-type": "text/plain",
			...(extra as { headers?: object }).headers,
		},
	});
}

/** The class every open file handle shares, so its methods can be watched. */
async function handlePrototype(): Promise<FileHandle> {
	const handle = await open(join(homeDir, "agent.token"));
	await handle.close();
	return Object.getPrototypeOf(handle) as FileHandle;
}

/**
 * Append `extra` bytes to `path` right after the first stat of a handle that
 * reports `size`, which is the moment a size check has just passed.
 */
async function growAfterStat(path: string, size: number, extra: number) {
	const proto = await handlePrototype();
	const realStat = proto.stat as (this: FileHandle) => Promise<Stats>;
	let grown = false;
	vi.spyOn(proto, "stat").mockImplementation(async function (this: FileHandle) {
		const info = await realStat.apply(this);
		if (!grown && info.isFile() && info.size === size) {
			grown = true;
			appendFileSync(path, Buffer.alloc(extra, 0x62));
		}
		return info;
	} as FileHandle["stat"]);
}

/** Count the bytes read through handle.read from now on. */
async function countReads(): Promise<{ total: number }> {
	const proto = await handlePrototype();
	const realRead = proto.read;
	const counter = { total: 0 };
	vi.spyOn(proto, "read").mockImplementation(async function (
		this: FileHandle,
		...args: unknown[]
	) {
		const result = await (
			realRead as (...a: unknown[]) => Promise<{ bytesRead: number }>
		).apply(this, args);
		counter.total += result.bytesRead;
		return result;
	} as FileHandle["read"]);
	return counter;
}

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-files-bounded-"));
	const tokenPath = join(homeDir, "agent.token");
	await writeFileFs(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
	app = buildServer({ tmuxSocketName: "portikus-test", tokenPath, homeDir });
	await app.ready();
});

afterAll(async () => {
	await app.close();
	await rm(homeDir, { recursive: true, force: true });
});

beforeEach(async () => {
	project = join(homeDir, "projects", "alpha");
	await rm(join(homeDir, "projects"), { recursive: true, force: true });
	await mkdir(project, { recursive: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

test("editor and diff stop at the byte limit when a file grows", async () => {
	const path = join(project, "growing.log");
	const start = MAX_EDITOR_FILE_BYTES - 10;
	await writeFileFs(path, Buffer.alloc(start, 0x61));
	await growAfterStat(path, start, 1024 * 1024);
	const reads = await countReads();

	const response = await request("GET", "growing.log");

	expect(response.statusCode).toBe(413);
	expect(response.json().error.code).toBe("FILE_TOO_LARGE");
	expect(reads.total).toBeLessThanOrEqual(MAX_EDITOR_FILE_BYTES + 1);
});

test("a save's etag check stops at the byte limit when the file on disk grows", async () => {
	const path = join(project, "growing.txt");
	const start = MAX_EDITOR_FILE_BYTES - 10;
	const original = Buffer.alloc(start, 0x61);
	await writeFileFs(path, original);
	await growAfterStat(path, start, 1024 * 1024);
	const reads = await countReads();

	const response = await request("PUT", "growing.txt", {
		payload: "replacement",
		headers: { "if-match": sha256(original) },
	});

	// Past the budget the file can match no etag the editor holds: it changed,
	// and the editor offers its reload-or-overwrite choice (SPEC.md §13.5).
	expect(response.statusCode).toBe(412);
	expect(response.json().error.code).toBe("FILE_CHANGED");
	expect(response.headers.etag).toBeUndefined();
	expect(reads.total).toBeLessThanOrEqual(MAX_EDITOR_FILE_BYTES + 1);
	expect((await readFileFs(path)).length).toBe(start + 1024 * 1024);
});

test("a file that grows past the byte limit while a save is in flight answers FILE_CHANGED", async () => {
	const path = join(project, "notes.txt");
	await writeFileFs(path, "one");
	const body = new PassThrough();
	const saving = writeFileLib(homeDir, "alpha", "notes.txt", body, {
		ifMatch: sha256("one"),
	});
	body.write("two");
	// The temporary file appears once the first condition check has passed.
	await vi.waitFor(async () => {
		expect((await readdir(project)).some((name) => name.includes(".portikus-"))).toBe(
			true,
		);
	});
	await writeFileFs(path, Buffer.alloc(MAX_EDITOR_FILE_BYTES + 1, 0x61));
	body.end();

	await expect(saving).rejects.toMatchObject({ code: "FILE_CHANGED", etag: null });
	expect((await readFileFs(path)).length).toBe(MAX_EDITOR_FILE_BYTES + 1);
});

test.skipIf(!haveMkfifo)(
	"a named pipe put in place while a save is in flight is refused as not a regular file",
	async () => {
		const path = join(project, "notes.txt");
		await writeFileFs(path, "one");
		const body = new PassThrough();
		const saving = writeFileLib(homeDir, "alpha", "notes.txt", body, {
			ifMatch: sha256("one"),
		});
		body.write("two");
		// The temporary file appears once the condition check has passed.
		await vi.waitFor(async () => {
			expect((await readdir(project)).some((name) => name.includes(".portikus-"))).toBe(
				true,
			);
		});
		await rm(path);
		await run("mkfifo", [path]);
		body.end();

		await expect(saving).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "not a regular file",
		});
	},
);

test("two simultaneous saves from one ETag yield exactly one success", async () => {
	await writeFileFs(join(project, "notes.txt"), "base");
	const etag = sha256("base");

	const [first, second] = await Promise.all([
		request("PUT", "notes.txt", {
			payload: "from tab one",
			headers: { "if-match": etag },
		}),
		request("PUT", "notes.txt", {
			payload: "from tab two",
			headers: { "if-match": etag },
		}),
	]);

	const statuses = [first.statusCode, second.statusCode].sort();
	expect(statuses).toEqual([200, 412]);
	const winner = first.statusCode === 200 ? first : second;
	const loser = first.statusCode === 200 ? second : first;
	expect(loser.json().error.code).toBe("FILE_CHANGED");
	expect(loser.headers.etag).toBe(winner.json().etag);
	const onDisk = await readFileFs(join(project, "notes.txt"), "utf8");
	expect(sha256(onDisk)).toBe(winner.json().etag);
});

test("a download of a growing file stops at the size it started with", async () => {
	const path = join(project, "growing.bin");
	await writeFileFs(path, Buffer.alloc(1000, 0x61));
	await growAfterStat(path, 1000, 64 * 1024);

	const response = await app.inject({
		method: "GET",
		url: "/projects/alpha/file?path=growing.bin&download=1",
		headers: { authorization: `Bearer ${TOKEN}` },
	});

	expect(response.statusCode).toBe(200);
	expect(response.headers["content-length"]).toBe("1000");
	expect(response.rawPayload.length).toBe(1000);
});

test("an empty download sends no bytes", async () => {
	await writeFileFs(join(project, "empty.bin"), "");
	const response = await app.inject({
		method: "GET",
		url: "/projects/alpha/file?path=empty.bin&download=1",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(200);
	expect(response.rawPayload.length).toBe(0);
});
