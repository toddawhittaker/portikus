import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { GitResult } from "./git-runner.js";

const gitResult = vi.hoisted(() => ({ value: undefined as GitResult | undefined }));

vi.mock("./git-runner.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./git-runner.js")>();
	return { ...actual, runGit: async () => gitResult.value };
});

const { createProject, gitInitProject, projectsDir } = await import("./projects.js");

let homeDir: string;

beforeEach(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-git-error-"));
	await mkdir(join(projectsDir(homeDir), "demo"), { recursive: true });
});

afterEach(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

function failed(stderr: string): GitResult {
	return {
		ok: false,
		stdout: Buffer.alloc(0),
		stderr,
		overflow: false,
		timedOut: false,
		exitCode: 128,
	};
}

function overflowed(): GitResult {
	return { ...failed(""), overflow: true, exitCode: null };
}

function timedOut(): GitResult {
	return { ...failed(""), timedOut: true, exitCode: null };
}

// Git's own text is matched to pick a code and never repeated (SPEC.md §24.8).
test.each([
	[
		"fatal: could not read Username for 'https://git.example': terminal prompts disabled",
		"GIT_AUTH_REQUIRED",
	],
	["git@git.example: Permission denied (publickey).", "GIT_AUTH_REQUIRED"],
	[
		"fatal: Authentication failed for 'https://git.example/a.git/'",
		"GIT_AUTH_REQUIRED",
	],
	[
		"remote: Repository not found.\nfatal: repository 'https://git.example/a.git/' not found",
		"GIT_REPO_NOT_FOUND",
	],
	["fatal: 'a.git' does not appear to be a git repository", "GIT_REPO_NOT_FOUND"],
	[
		"fatal: unable to access 'https://nowhere.example/': Could not resolve host: nowhere.example",
		"GIT_UNREACHABLE",
	],
	["ssh: connect to host git.example port 22: Connection refused", "GIT_UNREACHABLE"],
	[
		"fatal: unable to access 'https://git.example/': Failed to connect to git.example port 443",
		"GIT_UNREACHABLE",
	],
	["fatal: something else broke", "GIT_FAILED"],
	["", "GIT_FAILED"],
])("git saying %j answers %s with a fixed message", async (stderr, code) => {
	const marker = `marker-${Math.random().toString(36).slice(2)}`;
	gitResult.value = failed(`${stderr}\n${marker}\n`);
	const failure = await gitInitProject("demo", homeDir).catch(
		(error: unknown) => error,
	);
	expect(failure).toMatchObject({ code });
	expect((failure as Error).message).not.toContain(marker);
	expect((failure as Error).message).not.toContain("git.example");
});

test("a timeout and too much output have their own codes", async () => {
	gitResult.value = timedOut();
	await expect(gitInitProject("demo", homeDir)).rejects.toMatchObject({
		code: "GIT_TIMED_OUT",
	});
	gitResult.value = overflowed();
	await expect(gitInitProject("demo", homeDir)).rejects.toMatchObject({
		code: "GIT_OUTPUT_TOO_LARGE",
	});
});

test("git reporting a full disk answers STORAGE_FULL, not GIT_FAILED", async () => {
	// SPEC.md §27: the student must be told storage is the cause.
	gitResult.value = failed("error: unable to write file: No space left on device\n");
	await expect(gitInitProject("demo", homeDir)).rejects.toMatchObject({
		code: "STORAGE_FULL",
	});
});

test("a clone on a full disk answers STORAGE_FULL and leaves no folder", async () => {
	gitResult.value = failed("fatal: write error: No space left on device\n");
	await expect(
		createProject(
			{
				slug: "cloned",
				source: "clone",
				url: "https://example.com/a/b.git",
				gitInit: true,
			},
			homeDir,
		),
	).rejects.toMatchObject({ code: "STORAGE_FULL" });
	expect(await readdir(projectsDir(homeDir))).toEqual(["demo"]);
});

test("a template on an over-quota disk answers STORAGE_FULL", async () => {
	gitResult.value = failed("fatal: Disk quota exceeded\n");
	await expect(
		createProject(
			{
				slug: "tmpl",
				source: "template",
				url: "https://example.com/a/t.git",
				gitInit: true,
			},
			homeDir,
		),
	).rejects.toMatchObject({ code: "STORAGE_FULL" });
});
