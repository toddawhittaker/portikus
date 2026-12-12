import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ChecksFile } from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
	excludePortikusFiles,
	PORTIKUS_README,
	removeOldPastes,
	writePortikusReadme,
} from "./project-files.js";
import { buildServer } from "./server.js";

const run = promisify(execFile);
const TOKEN = "b".repeat(64);
const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.invalid",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.invalid",
};

let haveGit = true;
try {
	await run("git", ["--version"]);
} catch {
	haveGit = false;
}

let app: FastifyInstance;
let homeDir: string;
let projectsRoot: string;

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-project-files-"));
	projectsRoot = join(homeDir, "projects");
	const tokenPath = join(homeDir, "agent.token");
	await writeFile(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
	app = buildServer({ tmuxSocketName: "portikus-test-pf", tokenPath, homeDir });
	await app.ready();
});

afterAll(async () => {
	await app.close();
	await rm(homeDir, { recursive: true, force: true });
});

beforeEach(async () => {
	await rm(projectsRoot, { recursive: true, force: true });
	await mkdir(projectsRoot, { recursive: true });
});

function post(url: string, payload?: Record<string, unknown>) {
	return app.inject({
		method: "POST",
		url,
		headers: { authorization: `Bearer ${TOKEN}` },
		...(payload === undefined ? {} : { payload }),
	});
}

async function head(dir: string): Promise<string> {
	return (await run("git", ["symbolic-ref", "HEAD"], { cwd: dir })).stdout.trim();
}

/** Which of `paths` Git ignores in `dir`. */
async function ignored(dir: string, paths: string[]): Promise<string[]> {
	try {
		const { stdout } = await run("git", ["check-ignore", "--", ...paths], { cwd: dir });
		return stdout.split("\n").filter((line) => line !== "");
	} catch (error) {
		// Exit code 1 means none of them is ignored.
		if ((error as { code?: number }).code === 1) return [];
		throw error;
	}
}

const PORTIKUS_PATHS = [
	".portikus/pastes/one.png",
	".portikus/checks.json",
	".portikus/README.md",
];

/** A repository served over Git's dumb HTTP protocol, as in projects.test.ts. */
async function startOrigin(files: Record<string, string>) {
	const work = await mkdtemp(join(tmpdir(), "portikus-pf-origin-"));
	const source = join(work, "source");
	await mkdir(source);
	for (const [name, contents] of Object.entries(files)) {
		await writeFile(join(source, name), contents);
	}
	await run("git", ["init", "-q"], { cwd: source, env: GIT_ENV });
	await run("git", ["add", "-A"], { cwd: source, env: GIT_ENV });
	await run("git", ["commit", "-q", "-m", "first"], { cwd: source, env: GIT_ENV });
	const bare = join(work, "origin.git");
	await run("git", ["clone", "-q", "--bare", source, bare], { env: GIT_ENV });
	await run("git", ["update-server-info"], { cwd: bare, env: GIT_ENV });
	const server = createServer((request, response) => {
		const path = new URL(request.url ?? "/", "http://localhost").pathname;
		const file = join(work, path.replace(/^\/+/, ""));
		if (!file.startsWith(`${bare}/`)) {
			response.writeHead(404).end();
			return;
		}
		createReadStream(file)
			.on("error", () => response.writeHead(404).end())
			.pipe(response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}/origin.git`,
		stop: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(work, { recursive: true, force: true });
		},
	};
}

test("the README's checks example is a valid checks.json", () => {
	const example = /```json\n([\s\S]*?)```/.exec(PORTIKUS_README)?.[1];
	expect(example).toBeDefined();
	expect(ChecksFile.safeParse(JSON.parse(example as string)).success).toBe(true);
});

test.skipIf(!haveGit)(
	"a new project starts on main, ignores .portikus working files, and gets the README",
	async () => {
		const response = await post("/projects", {
			slug: "fresh",
			source: "new",
			gitInit: true,
		});
		expect(response.statusCode).toBe(201);
		const dir = join(projectsRoot, "fresh");
		expect(await head(dir)).toBe("refs/heads/main");
		expect(await ignored(dir, PORTIKUS_PATHS)).toEqual([".portikus/pastes/one.png"]);
		expect(await readFile(join(dir, ".portikus", "README.md"), "utf8")).toBe(
			PORTIKUS_README,
		);
		// Nothing is committed on the student's behalf (SPEC.md §12.5).
		await expect(run("git", ["rev-parse", "HEAD"], { cwd: dir })).rejects.toThrow();
	},
);

test("a new project without Git still gets the README", async () => {
	const response = await post("/projects", {
		slug: "plain",
		source: "new",
		gitInit: false,
	});
	expect(response.statusCode).toBe(201);
	expect(
		await readFile(join(projectsRoot, "plain", ".portikus", "README.md"), "utf8"),
	).toBe(PORTIKUS_README);
});

test.skipIf(!haveGit)("Initialize Git starts the repository on main", async () => {
	await mkdir(join(projectsRoot, "later"));
	expect((await post("/projects/later/git-init")).statusCode).toBe(200);
	expect(await head(join(projectsRoot, "later"))).toBe("refs/heads/main");
});

test.skipIf(!haveGit)(
	"Initialize Git with an existing .gitignore puts the lines in .git/info/exclude",
	async () => {
		const dir = join(projectsRoot, "own");
		await mkdir(dir);
		await writeFile(join(dir, ".gitignore"), "mine\n");
		expect((await post("/projects/own/git-init")).statusCode).toBe(200);
		expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("mine\n");
		expect(await ignored(dir, PORTIKUS_PATHS)).toEqual([".portikus/pastes/one.png"]);
	},
);

test.skipIf(!haveGit)(
	"a template starts on main, keeps its .gitignore, and gets the README",
	async () => {
		const origin = await startOrigin({ ".gitignore": "theirs\n", "a.txt": "a\n" });
		const response = await post("/projects", {
			slug: "tpl",
			source: "template",
			url: origin.url,
			gitInit: true,
		});
		expect(response.statusCode).toBe(201);
		const dir = join(projectsRoot, "tpl");
		expect(await head(dir)).toBe("refs/heads/main");
		expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("theirs\n");
		expect(await ignored(dir, PORTIKUS_PATHS)).toEqual([".portikus/pastes/one.png"]);
		expect(await readFile(join(dir, ".portikus", "README.md"), "utf8")).toBe(
			PORTIKUS_README,
		);
		await origin.stop();
	},
);

test.skipIf(!haveGit)(
	"a clone changes no tracked file, ignores .portikus working files, and names itself",
	async () => {
		const origin = await startOrigin({
			"README.md": "Intro\n\n# **IPEDS** [Oracle](https://example.com)\n",
			".gitignore": "theirs\n",
		});
		const response = await post("/projects", {
			slug: "ipeds-oracle",
			source: "clone",
			url: origin.url,
			gitInit: true,
		});
		expect(response.statusCode).toBe(201);
		expect(response.json().suggestedName).toBe("IPEDS Oracle");
		const dir = join(projectsRoot, "ipeds-oracle");
		const { stdout } = await run("git", ["status", "--porcelain"], { cwd: dir });
		expect(stdout).toBe("");
		expect(await ignored(dir, PORTIKUS_PATHS)).toEqual([".portikus/pastes/one.png"]);
		await origin.stop();
	},
);

test.skipIf(!haveGit)(
	"a clone without a README heading falls back to package.json",
	async () => {
		const origin = await startOrigin({
			"README.md": "no heading here\n",
			"package.json": JSON.stringify({ name: "@scope/todo-api" }),
		});
		const response = await post("/projects", {
			slug: "todo",
			source: "clone",
			url: origin.url,
			gitInit: true,
		});
		expect(response.json().suggestedName).toBe("Todo Api");
		await origin.stop();
	},
);

/**
 * Clone a repository whose README.md is replaced right after the clone by the
 * given shell lines (a stand-in for whatever a student's repository holds), and
 * report the name the clone suggests. package.json names it when the README
 * cannot be used (SPEC.md §24.2).
 */
async function suggestedAfter(replaceReadme: string): Promise<string | undefined> {
	const origin = await startOrigin({
		"README.md": "# Readme Heading\n",
		"package.json": JSON.stringify({ name: "todo-api" }),
	});
	const fakeBin = await mkdtemp(join(tmpdir(), "portikus-fakebin-"));
	const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
	// The last argument of a clone is the folder it lands in.
	await writeFile(
		join(fakeBin, "git"),
		`#!/bin/sh\n'${realGit}' "$@" || exit $?\nfor arg in "$@"; do last="$arg"; done\ncase " $* " in *" clone "*) cd "$last" && { ${replaceReadme}; } ;; esac\nexit 0\n`,
		{ mode: 0o755 },
	);
	const realPath = process.env.PATH;
	process.env.PATH = `${fakeBin}:${realPath}`;
	try {
		const response = await post("/projects", {
			slug: "named",
			source: "clone",
			url: origin.url,
			gitInit: true,
		});
		expect(response.statusCode).toBe(201);
		return response.json().suggestedName;
	} finally {
		process.env.PATH = realPath;
		await rm(fakeBin, { recursive: true, force: true });
		await origin.stop();
	}
}

describe.skipIf(!haveGit)("the files that name a clone are read safely", () => {
	test("a README within the size limit names the project", async () => {
		expect(await suggestedAfter("true")).toBe("Readme Heading");
	});

	test("a README of exactly 64 KiB is still read", async () => {
		const readme =
			"{ printf '# Edge Heading\\n'; head -c 65521 /dev/zero | tr '\\0' a; } > README.md";
		expect(await suggestedAfter(readme)).toBe("Edge Heading");
	});

	test("a README past 64 KiB is not read", async () => {
		const readme =
			"{ printf '# Big Heading\\n'; head -c 65523 /dev/zero | tr '\\0' a; } > README.md";
		expect(await suggestedAfter(readme)).toBe("Todo Api");
	});

	test("a missing README falls through to package.json", async () => {
		expect(await suggestedAfter("rm README.md")).toBe("Todo Api");
	});

	test("a named pipe for a README does not block and is not read", async () => {
		expect(await suggestedAfter("rm README.md && mkfifo README.md")).toBe("Todo Api");
	});

	test("a symlinked README is not followed", async () => {
		const replaceReadme =
			"printf '# Linked Heading\\n' > linked.txt && rm README.md && ln -s linked.txt README.md";
		expect(await suggestedAfter(replaceReadme)).toBe("Todo Api");
	});

	test("a folder named README.md is not read", async () => {
		expect(await suggestedAfter("rm README.md && mkdir README.md")).toBe("Todo Api");
	});
});

test("the exclude lines are added once", async () => {
	const dir = await mkdtemp(join(tmpdir(), "portikus-exclude-"));
	await mkdir(join(dir, ".git", "info"), { recursive: true });
	await writeFile(join(dir, ".git", "info", "exclude"), "# git's own\n*.tmp");
	await excludePortikusFiles(dir);
	await excludePortikusFiles(dir);
	expect(await readFile(join(dir, ".git", "info", "exclude"), "utf8")).toBe(
		"# git's own\n*.tmp\n.portikus/*\n!.portikus/checks.json\n!.portikus/README.md\n",
	);
	await rm(dir, { recursive: true, force: true });
});

test("an existing README is never overwritten, and a symlinked .portikus is not followed", async () => {
	const dir = await mkdtemp(join(tmpdir(), "portikus-readme-"));
	await mkdir(join(dir, "a", ".portikus"), { recursive: true });
	await writeFile(join(dir, "a", ".portikus", "README.md"), "mine\n");
	await writePortikusReadme(join(dir, "a"));
	expect(await readFile(join(dir, "a", ".portikus", "README.md"), "utf8")).toBe(
		"mine\n",
	);

	await mkdir(join(dir, "outside"));
	await mkdir(join(dir, "b"));
	await symlink(join(dir, "outside"), join(dir, "b", ".portikus"));
	await writePortikusReadme(join(dir, "b"));
	await expect(readFile(join(dir, "outside", "README.md"), "utf8")).rejects.toThrow();
	await rm(dir, { recursive: true, force: true });
});

test("an unexpected project route error is INTERNAL, not TMUX_FAILED", async () => {
	// ~/projects as a file makes listing fail in a way no route expects.
	await rm(projectsRoot, { recursive: true, force: true });
	await writeFile(projectsRoot, "not a directory");
	const response = await app.inject({
		method: "GET",
		url: "/projects",
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	expect(response.statusCode).toBe(500);
	expect(response.json().error.code).toBe("INTERNAL");
	await rm(projectsRoot, { force: true });
});

function put(slug: string, path: string, body: string) {
	return app.inject({
		method: "PUT",
		url: `/projects/${slug}/file?path=${encodeURIComponent(path)}`,
		headers: {
			authorization: `Bearer ${TOKEN}`,
			"if-none-match": "*",
			"content-type": "text/plain",
		},
		payload: body,
	});
}

/** A project from before the exclude lines: a repository with its own .gitignore and no exclude lines. */
async function olderRepo(slug: string): Promise<string> {
	const dir = join(projectsRoot, slug);
	await mkdir(dir, { recursive: true });
	await run("git", ["init", "-q"], { cwd: dir, env: GIT_ENV });
	await writeFile(join(dir, ".gitignore"), "node_modules/\n");
	await rm(join(dir, ".git", "info", "exclude"), { force: true });
	return dir;
}

test.skipIf(!haveGit)(
	"an older repository gets the exclude lines on its first write under .portikus",
	async () => {
		const dir = await olderRepo("older");
		for (const path of [".portikus", ".portikus/pastes"]) {
			expect((await post("/projects/older/mkdir", { path })).statusCode).toBe(201);
		}
		expect((await put("older", ".portikus/pastes/one.png", "png")).statusCode).toBe(
			200,
		);
		expect((await put("older", ".portikus/checks.json", "{}")).statusCode).toBe(200);

		const { stdout } = await run(
			"git",
			["status", "--porcelain", "--untracked-files=all"],
			{
				cwd: dir,
			},
		);
		expect(stdout).toContain(".portikus/checks.json");
		expect(stdout).not.toContain("pastes");
		expect(await ignored(dir, PORTIKUS_PATHS)).toEqual([".portikus/pastes/one.png"]);
		expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("node_modules/\n");

		const exclude = await readFile(join(dir, ".git", "info", "exclude"), "utf8");
		expect(exclude.split("\n").filter((line) => line === ".portikus/*")).toHaveLength(
			1,
		);
		// No README on these writes; that is for new projects only.
		await expect(readFile(join(dir, ".portikus", "README.md"))).rejects.toThrow();
	},
);

test.skipIf(!haveGit)(
	"a write outside .portikus leaves the exclude file alone",
	async () => {
		const dir = await olderRepo("plainwrite");
		expect((await put("plainwrite", "notes.txt", "hi")).statusCode).toBe(200);
		await expect(readFile(join(dir, ".git", "info", "exclude"))).rejects.toThrow();
	},
);

test("a project that is not a Git repository is left alone", async () => {
	const dir = join(projectsRoot, "nogit");
	await mkdir(join(dir, ".portikus"), { recursive: true });
	expect((await put("nogit", ".portikus/checks.json", "{}")).statusCode).toBe(200);
	await expect(readFile(join(dir, ".git"))).rejects.toThrow();
});

test.skipIf(!haveGit)("a failed exclude update does not fail the write", async () => {
	const dir = await olderRepo("broken");
	await rm(join(dir, ".git", "info"), { recursive: true, force: true });
	await writeFile(join(dir, ".git", "info"), "not a directory");
	await mkdir(join(dir, ".portikus"));
	expect((await put("broken", ".portikus/checks.json", "{}")).statusCode).toBe(200);
});

describe("old pastes", () => {
	const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);

	async function pastesDir(slug: string): Promise<string> {
		const dir = join(projectsRoot, slug, ".portikus", "pastes");
		await mkdir(dir, { recursive: true });
		return dir;
	}

	async function aged(path: string, contents = "x"): Promise<void> {
		await writeFile(path, contents);
		await utimes(path, eightDaysAgo, eightDaysAgo);
	}

	test("a new paste removes old pastes and keeps recent ones", async () => {
		const dir = await pastesDir("p");
		await aged(join(dir, "2026-01-01T10-00-00.png"));
		await aged(join(dir, "2026-01-01T10-00-00-2.jpeg"));
		await writeFile(join(dir, "2026-09-28T10-00-00.png"), "recent");
		expect(
			(await put("p", ".portikus/pastes/2026-09-29T10-00-00.png", "new")).statusCode,
		).toBe(200);
		expect((await readdir(dir)).sort()).toEqual([
			"2026-09-28T10-00-00.png",
			"2026-09-29T10-00-00.png",
		]);
	});

	test("non-matching files and symlinks are left alone", async () => {
		const dir = await pastesDir("p");
		const outside = join(homeDir, "outside.png");
		await aged(outside);
		await aged(join(dir, "notes.png"));
		await aged(join(dir, "2026-01-01T10-00-00.gif"));
		await mkdir(join(dir, "2026-01-01T10-00-01.png"));
		await symlink(outside, join(dir, "2026-01-01T10-00-02.png"));
		await removeOldPastes(join(projectsRoot, "p"));
		expect((await readdir(dir)).sort()).toEqual([
			"2026-01-01T10-00-00.gif",
			"2026-01-01T10-00-01.png",
			"2026-01-01T10-00-02.png",
			"notes.png",
		]);
		expect(await readFile(outside, "utf8")).toBe("x");
	});

	test("dropped-file folders lose files past the cap and empty old folders", async () => {
		const dir = await pastesDir("p");
		const old = join(dir, "2026-01-01T10-00-00");
		const mixed = join(dir, "2026-01-02T10-00-00-2");
		const recent = join(dir, "2026-09-28T10-00-00");
		for (const folder of [old, mixed, recent]) await mkdir(folder);
		await aged(join(old, "screenshot with spaces.png"));
		await aged(join(old, "notes.pdf"));
		await aged(join(mixed, "stale.png"));
		await writeFile(join(mixed, "fresh.png"), "fresh");
		await writeFile(join(recent, "new.png"), "recent");
		await utimes(old, eightDaysAgo, eightDaysAgo);
		await utimes(mixed, eightDaysAgo, eightDaysAgo);
		await removeOldPastes(join(projectsRoot, "p"));
		// The old folder is gone; a folder with a fresh file keeps only that file.
		expect((await readdir(dir)).sort()).toEqual([
			"2026-01-02T10-00-00-2",
			"2026-09-28T10-00-00",
		]);
		expect(await readdir(mixed)).toEqual(["fresh.png"]);
		expect(await readdir(recent)).toEqual(["new.png"]);
	});

	test("a fresh empty drop folder survives the cleanup", async () => {
		const dir = await pastesDir("p");
		await mkdir(join(dir, "2026-09-29T10-00-00"));
		await removeOldPastes(join(projectsRoot, "p"));
		expect(await readdir(dir)).toEqual(["2026-09-29T10-00-00"]);
	});

	test("symlinks and other folders inside drop folders are left alone", async () => {
		const dir = await pastesDir("p");
		const outside = join(homeDir, "outside-drop.png");
		await aged(outside);
		const folder = join(dir, "2026-01-01T10-00-00");
		await mkdir(join(folder, "nested"), { recursive: true });
		await aged(join(folder, "nested", "deep.png"));
		await symlink(outside, join(folder, "link.png"));
		await utimes(folder, eightDaysAgo, eightDaysAgo);
		// A symlinked stamp folder is never entered.
		const target = join(homeDir, "elsewhere-drop");
		await mkdir(target, { recursive: true });
		await aged(join(target, "x.png"));
		await symlink(target, join(dir, "2026-01-01T10-00-01"));
		await removeOldPastes(join(projectsRoot, "p"));
		expect((await readdir(folder)).sort()).toEqual(["link.png", "nested"]);
		expect(await readdir(join(folder, "nested"))).toEqual(["deep.png"]);
		expect(await readFile(outside, "utf8")).toBe("x");
		expect(await readdir(target)).toEqual(["x.png"]);
	});

	test("a symlinked pastes folder is never followed", async () => {
		const target = join(homeDir, "elsewhere");
		await mkdir(target, { recursive: true });
		await aged(join(target, "2026-01-01T10-00-00.png"));
		await mkdir(join(projectsRoot, "p", ".portikus"), { recursive: true });
		await symlink(target, join(projectsRoot, "p", ".portikus", "pastes"));
		await removeOldPastes(join(projectsRoot, "p"));
		expect(await readdir(target)).toEqual(["2026-01-01T10-00-00.png"]);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a failed cleanup does not fail the paste",
		async () => {
			const dir = await pastesDir("p");
			await aged(join(dir, "2026-01-01T10-00-00.png"));
			// Writable but not listable: the write works and the cleanup's readdir fails.
			await chmod(dir, 0o300);
			try {
				const response = await put(
					"p",
					".portikus/pastes/2026-09-29T10-00-00.png",
					"new",
				);
				expect(response.statusCode).toBe(200);
			} finally {
				await chmod(dir, 0o700);
			}
			expect((await readdir(dir)).sort()).toEqual([
				"2026-01-01T10-00-00.png",
				"2026-09-29T10-00-00.png",
			]);
		},
	);
});
