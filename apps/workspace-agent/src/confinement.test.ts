/**
 * Confinement on held directory handles (SPEC.md §24.6): the projects root
 * is a verified directory, every later step is taken from a handle rather
 * than a path that can change, shared reads refuse hard-link aliases, and
 * a request that names the directory identity it expects is refused when
 * the project directory is a different one (SPEC.md §7.6).
 */
import {
	link,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { DIRECTORY_ID_HEADER } from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { locate, openLocatedFile } from "./beneath.js";
import { readZipEntries } from "./extract.js";
import { listDirAt, readFileAt, writeFileAt } from "./files.js";
import { archiveProjectPaths } from "./project-archive.js";
import { openProject } from "./project-dir.js";
import { buildServer } from "./server.js";

/** Run once, just after the next project is opened; a test arms it to swap the folder. */
const afterOpen = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));

vi.mock("./project-dir.js", async (original) => {
	const real = await original<typeof import("./project-dir.js")>();
	return {
		...real,
		openProject: async (...args: Parameters<typeof real.openProject>) => {
			const opened = await real.openProject(...args);
			const run = afterOpen.run;
			afterOpen.run = null;
			await run?.();
			return opened;
		},
	};
});

const TOKEN = "c".repeat(64);

let app: FastifyInstance;
let homeDir: string;
let projectsRoot: string;
let project: string;
let outside: string;

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-confine-"));
	projectsRoot = join(homeDir, "projects");
	const tokenPath = join(homeDir, "agent.token");
	await writeFile(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
	app = buildServer({ tmuxSocketName: "portikus-test", tokenPath, homeDir });
	await app.ready();
});

afterAll(async () => {
	await app.close();
	await rm(homeDir, { recursive: true, force: true });
});

beforeEach(async () => {
	await rm(projectsRoot, { recursive: true, force: true });
	await rm(join(homeDir, "outside"), { recursive: true, force: true });
	project = join(projectsRoot, "alpha");
	outside = join(homeDir, "outside");
	await mkdir(join(project, "sub"), { recursive: true });
	await writeFile(join(project, "sub", "a.txt"), "inside");
	await mkdir(join(outside, "sub"), { recursive: true });
	await writeFile(join(outside, "sub", "a.txt"), "outside-secret");
	await writeFile(join(outside, "a.txt"), "outside-secret");
});

function call(
	method: "GET" | "POST" | "PUT" | "DELETE",
	url: string,
	extra: { headers?: Record<string, string>; payload?: unknown } = {},
) {
	return app.inject({
		method,
		url,
		headers: { authorization: `Bearer ${TOKEN}`, ...extra.headers },
		...(extra.payload === undefined ? {} : { payload: extra.payload as string }),
	});
}

/** Every file and its content under `dir`, so a test can see nothing changed. */
async function snapshot(dir: string): Promise<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
		const path = join(entry.parentPath, entry.name);
		out[path] = entry.isFile() ? await readFile(path, "utf8") : "<dir>";
	}
	return out;
}

/** The entry names of a zip stream, read from its central directory. */
async function zipNames(stream: Readable): Promise<string[]> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(chunk as Buffer);
	const file = join(homeDir, "out.zip");
	await writeFile(file, Buffer.concat(chunks));
	const { open } = await import("node:fs/promises");
	const handle = await open(file);
	try {
		return (await readZipEntries(handle)).map((entry) => entry.name);
	} finally {
		await handle.close();
		await rm(file);
	}
}

describe("project root cannot be redirected", () => {
	test("a projects folder that is a symlink is refused by every operation", async () => {
		await rm(projectsRoot, { recursive: true, force: true });
		await mkdir(join(outside, "alpha"));
		await writeFile(join(outside, "alpha", "secret.txt"), "outside-secret");
		await symlink(outside, projectsRoot);
		const before = await snapshot(outside);
		const answers = await Promise.all([
			call("GET", "/projects"),
			call("GET", "/projects/alpha"),
			call("GET", "/projects/alpha/tree?path="),
			call("GET", "/projects/alpha/file?path=secret.txt"),
			call("GET", "/projects/alpha/archive"),
			call("PUT", "/projects/alpha/file?path=new.txt", {
				headers: { "if-none-match": "*", "content-type": "text/plain" },
				payload: "planted",
			}),
			call("POST", "/projects/alpha/mkdir", { payload: { path: "made" } }),
			call("DELETE", "/projects/alpha/file?path=secret.txt"),
			call("POST", "/projects/alpha/rename", { payload: { to: "moved" } }),
			call("POST", "/projects", {
				payload: { slug: "fresh", source: "new", gitInit: false },
			}),
		]);
		for (const answer of answers) {
			expect(answer.statusCode).toBeGreaterThanOrEqual(400);
			expect(answer.body).not.toContain("outside-secret");
		}
		expect(await snapshot(outside)).toEqual(before);
	});
});

describe("ancestor change stays confined across file and archive operations", () => {
	test("a project directory swapped for a link after it is opened is never followed", async () => {
		const held = await openProject(homeDir, "alpha");
		try {
			await rename(project, join(projectsRoot, "alpha-old"));
			await symlink(outside, project);
			const before = await snapshot(outside);

			const read = await readFileAt(held, "sub/a.txt");
			expect(read.body?.toString()).toBe("inside");
			await writeFileAt(held, "new.txt", Readable.from([Buffer.from("written")]), {
				ifNoneMatch: true,
			});
			const listing = await listDirAt(held, "");
			expect(listing.entries.map((entry) => entry.name).sort()).toEqual(
				["sub", "new.txt"].sort(),
			);
			expect(await readFile(join(projectsRoot, "alpha-old", "new.txt"), "utf8")).toBe(
				"written",
			);
			expect(await snapshot(outside)).toEqual(before);
		} finally {
			await held.close();
		}
	});

	test("a project directory swapped for a link after an archive opens it is never followed", async () => {
		const before = await snapshot(outside);
		afterOpen.run = async () => {
			await rename(project, join(projectsRoot, "alpha-old"));
			await symlink(outside, project);
		};
		const stream = await archiveProjectPaths(
			homeDir,
			"alpha",
			[],
			new AbortController().signal,
		);
		expect(afterOpen.run).toBeNull();
		const names = await zipNames(stream);
		expect(names.sort()).toEqual(["alpha/", "alpha/sub/", "alpha/sub/a.txt"]);
		expect(await snapshot(outside)).toEqual(before);
	});

	test("a folder inside the project swapped for a link after the walk is never followed", async () => {
		const held = await openProject(homeDir, "alpha");
		try {
			const located = await locate(held, "sub/a.txt", { follow: true });
			await rename(join(project, "sub"), join(project, "sub-old"));
			await symlink(join(outside, "sub"), join(project, "sub"));
			const handle = await openLocatedFile(located);
			try {
				expect(await handle.readFile("utf8")).toBe("inside");
			} finally {
				await handle.close();
			}
			// A fresh walk sees the link and refuses it, since it leaves the project.
			await expect(readFileAt(held, "sub/a.txt")).rejects.toMatchObject({
				code: "PATH_INVALID",
			});
		} finally {
			await held.close();
		}
	});

	test("a project folder replaced by a link is refused by the routes", async () => {
		await rename(project, join(projectsRoot, "alpha-old"));
		await symlink(outside, project);
		const before = await snapshot(outside);
		for (const url of [
			"/projects/alpha/file?path=a.txt",
			"/projects/alpha/tree?path=sub",
			"/projects/alpha/archive",
			"/projects/alpha/archive?path=sub",
		]) {
			const answer = await call("GET", url);
			expect(answer.statusCode, url).toBe(400);
			expect(answer.body).not.toContain("outside-secret");
		}
		expect(await snapshot(outside)).toEqual(before);
	});
});

describe("shared reads reject hard-link aliases", () => {
	beforeEach(async () => {
		await writeFile(join(project, ".env"), "SECRET=hunter2\n");
		await link(join(project, ".env"), join(project, "notes.txt"));
		await writeFile(join(project, "plain.txt"), "plain\n");
	});

	test("a shared read of a hard link answers as missing", async () => {
		for (const query of ["&nolinks=1", "&nolinks=1&download=1"]) {
			const answer = await call("GET", `/projects/alpha/file?path=notes.txt${query}`);
			expect(answer.statusCode).toBe(404);
			expect(answer.json().error.code).toBe("FILE_NOT_FOUND");
			expect(answer.body).not.toContain("hunter2");
		}
		const plain = await call("GET", "/projects/alpha/file?path=plain.txt&nolinks=1");
		expect(plain.body).toBe("plain\n");
	});

	test("a shared read of a hard link to a file outside the project answers as missing", async () => {
		await link(join(outside, "a.txt"), join(project, "readme.md"));
		const answer = await call("GET", "/projects/alpha/file?path=readme.md&nolinks=1");
		expect(answer.statusCode).toBe(404);
		expect(answer.body).not.toContain("outside-secret");
	});

	test("the owner reads an ordinary hard link but not a secret-looking one", async () => {
		const ordinary = await call("GET", "/projects/alpha/file?path=notes.txt");
		expect(ordinary.statusCode).toBe(200);
		expect(ordinary.body).toBe("SECRET=hunter2\n");
		const secret = await call("GET", "/projects/alpha/file?path=.env");
		expect(secret.statusCode).toBe(404);
		expect(secret.json().error.code).toBe("FILE_NOT_FOUND");
		await rm(join(project, "notes.txt"));
		const single = await call("GET", "/projects/alpha/file?path=.env");
		expect(single.statusCode).toBe(200);
	});
});

describe("the expected directory identity", () => {
	async function identity(): Promise<string> {
		const listed = await call("GET", "/projects");
		const alpha = (
			listed.json().projects as { slug: string; directoryId: string }[]
		).find((entry) => entry.slug === "alpha");
		return alpha?.directoryId as string;
	}

	test("a matching identity is served and an absent one keeps today's behaviour", async () => {
		const id = await identity();
		const matched = await call("GET", "/projects/alpha/tree?path=", {
			headers: { [DIRECTORY_ID_HEADER]: id },
		});
		expect(matched.statusCode).toBe(200);
		expect((await call("GET", "/projects/alpha/tree?path=")).statusCode).toBe(200);
	});

	test("a different directory at the slug answers PROJECT_NOT_FOUND on every route", async () => {
		const id = await identity();
		// The original folder is gone and a new one took its name.
		await rename(project, join(projectsRoot, "alpha-old"));
		await mkdir(join(project, "sub"), { recursive: true });
		await writeFile(join(project, "sub", "a.txt"), "replacement");
		await writeFile(join(project, "starter.zip"), "not used");
		const headers = { [DIRECTORY_ID_HEADER]: id };
		const answers: [string, Awaited<ReturnType<typeof call>>][] = [];
		for (const [method, url, payload] of [
			["GET", "/projects/alpha", undefined],
			["GET", "/projects/alpha/tree?path=sub", undefined],
			["GET", "/projects/alpha/file?path=sub%2Fa.txt", undefined],
			["GET", "/projects/alpha/archive", undefined],
			["GET", "/projects/alpha/archive?path=sub&check=1", undefined],
			["GET", "/projects/alpha/git/status", undefined],
			["GET", "/projects/alpha/git/diff?path=sub%2Fa.txt", undefined],
			["GET", "/projects/alpha/checks", undefined],
			["POST", "/projects/alpha/rename", { to: "renamed" }],
			["POST", "/projects/alpha/duplicate", { to: "copied" }],
			["POST", "/projects/alpha/git-init", undefined],
			["POST", "/projects/alpha/extract", { path: "starter.zip" }],
			["POST", "/projects/alpha/mkdir", { path: "made" }],
			["DELETE", "/projects/alpha/file?path=sub%2Fa.txt", undefined],
		] as const) {
			answers.push([
				`${method} ${url}`,
				await call(method, url, { headers, ...(payload ? { payload } : {}) }),
			]);
		}
		for (const [label, answer] of answers) {
			expect(answer.statusCode, label).toBe(404);
			expect(answer.json().error.code, label).toBe("PROJECT_NOT_FOUND");
			expect(answer.body, label).not.toContain("replacement");
		}
		expect((await readdir(projectsRoot)).sort()).toEqual(["alpha", "alpha-old"]);
		expect((await readdir(project)).sort()).toEqual(["starter.zip", "sub"]);
		expect(await readFile(join(project, "sub", "a.txt"), "utf8")).toBe("replacement");
	});

	test("a folder deleted and made again at the name is a stranger, even on the same inode", async () => {
		const id = await identity();
		const inode = (await stat(project)).ino;
		await rm(project, { recursive: true });
		await mkdir(join(project, "sub"), { recursive: true });
		await writeFile(join(project, "sub", "a.txt"), "replacement");
		// ext4 hands a freed inode straight back; the check must not rest on it.
		if ((await stat(project)).ino !== inode) {
			console.warn(
				"test filesystem did not reuse the inode; the reuse case is not exercised",
			);
		}
		const headers = { [DIRECTORY_ID_HEADER]: id };
		for (const url of [
			"/projects/alpha/tree?path=sub",
			"/projects/alpha/file?path=sub%2Fa.txt",
		]) {
			const answer = await call("GET", url, { headers });
			expect(answer.statusCode, url).toBe(404);
			expect(answer.json().error.code, url).toBe("PROJECT_NOT_FOUND");
			expect(answer.body, url).not.toContain("replacement");
		}
		expect(await identity()).not.toBe(id);
	});

	test("a genuine rename keeps the identity", async () => {
		const id = await identity();
		await rename(project, join(projectsRoot, "beta"));
		const listed = (await call("GET", "/projects")).json().projects as {
			slug: string;
			directoryId: string;
		}[];
		expect(listed).toEqual([
			expect.objectContaining({ slug: "beta", directoryId: id }),
		]);
		const answer = await call("GET", "/projects/beta/file?path=sub%2Fa.txt", {
			headers: { [DIRECTORY_ID_HEADER]: id },
		});
		expect(answer.statusCode).toBe(200);
	});

	test("an identity stored as the inode alone still matches its own folder", async () => {
		const inode = String((await stat(project)).ino);
		expect(await identity()).toMatch(new RegExp(`^${inode}:\\d+$`));
		const own = await call("GET", "/projects/alpha/file?path=sub%2Fa.txt", {
			headers: { [DIRECTORY_ID_HEADER]: inode },
		});
		expect(own.statusCode).toBe(200);
		const other = await call("GET", "/projects/alpha/file?path=sub%2Fa.txt", {
			headers: { [DIRECTORY_ID_HEADER]: `${inode}1` },
		});
		expect(other.json().error.code).toBe("PROJECT_NOT_FOUND");
	});
});
