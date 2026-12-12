/**
 * A Git probe that is killed or times out says nothing about the project:
 * it must be a Git failure, never "not a repository", "no rename, no
 * conflict" or "no HEAD" (SPEC.md §12.1, §12.6, §12.7).
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { GitResult } from "./git-runner.js";

/** The argument lists that answer as a killed git, matched on their start. */
const failing = vi.hoisted(() => ({
	prefixes: [] as string[][],
	result: null as unknown,
}));

vi.mock("./git-runner.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./git-runner.js")>();
	const fails = (args: readonly string[]) =>
		failing.prefixes.some((prefix) => prefix.every((arg, i) => args[i] === arg));
	return {
		...actual,
		runGit: (...args: Parameters<typeof actual.runGit>) =>
			fails(args[0]) ? Promise.resolve(failing.result) : actual.runGit(...args),
		readGit: (...args: Parameters<typeof actual.readGit>) =>
			fails(args[0]) ? Promise.resolve(failing.result) : actual.readGit(...args),
	};
});

const { gitDiff, gitStatus } = await import("./git.js");
const { baselineDiff, baselineStatus, recordBaseline } = await import(
	"./git-baseline.js"
);

const execFileAsync = promisify(execFile);
const GIT_ENV = {
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

let homeDir: string;
let project: string;
let baseline: string;

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-git-probes-"));
	project = join(homeDir, "projects", "demo");
	await mkdir(project, { recursive: true });
	const env = { ...process.env, ...GIT_ENV };
	await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: project, env });
	await writeFile(join(project, "a.txt"), "first\n");
	await execFileAsync("git", ["add", "a.txt"], { cwd: project, env });
	await execFileAsync("git", ["commit", "-m", "first"], { cwd: project, env });
	await writeFile(join(project, "a.txt"), "second\n");
	baseline = (await recordBaseline(project)).baselineObjectId ?? "";
	expect(baseline).toMatch(/^[0-9a-f]{40}$/);
});

afterAll(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

afterEach(() => {
	failing.prefixes = [];
});

function killed(timedOut: boolean): GitResult {
	return {
		ok: false,
		stdout: Buffer.alloc(0),
		stderr: "",
		overflow: false,
		timedOut,
		exitCode: null,
	};
}

const BOTH = [killed(true), killed(false)];

async function failsWithGit(
	prefix: string[],
	call: () => Promise<unknown>,
): Promise<void> {
	failing.prefixes = [prefix];
	for (const result of BOTH) {
		failing.result = result;
		await expect(call()).rejects.toMatchObject({ code: "GIT_FAILED" });
	}
}

describe("a killed or timed-out probe is a Git failure", () => {
	test("the repository-root check, for status and baseline status", async () => {
		await failsWithGit(["rev-parse", "--show-toplevel"], () =>
			gitStatus(homeDir, "demo", { hidden: false }),
		);
		await failsWithGit(["rev-parse", "--show-toplevel"], () =>
			baselineStatus(homeDir, "demo", baseline),
		);
	});

	test("the rename and conflict scan of a diff", async () => {
		await failsWithGit(["status", "--porcelain=v2", "--untracked-files=no"], () =>
			gitDiff(homeDir, "demo", "a.txt"),
		);
	});

	test("the HEAD check and the type check of a diff", async () => {
		await failsWithGit(["rev-parse", "--verify", "HEAD"], () =>
			gitDiff(homeDir, "demo", "a.txt"),
		);
		await failsWithGit(["cat-file", "-t"], () => gitDiff(homeDir, "demo", "a.txt"));
	});

	test("the rename scan and the type check of a baseline diff", async () => {
		await failsWithGit(["diff", "-z"], () =>
			baselineDiff(homeDir, "demo", baseline, "a.txt"),
		);
		await failsWithGit(["cat-file", "-t"], () =>
			baselineDiff(homeDir, "demo", baseline, "a.txt"),
		);
	});

	test("a rename scan that exits non-zero still gives the diff, without rename info", async () => {
		failing.prefixes = [["status", "--porcelain=v2", "--untracked-files=no"]];
		failing.result = {
			ok: false,
			stdout: Buffer.alloc(0),
			stderr: "fatal: bad .gitmodules entry",
			overflow: false,
			timedOut: false,
			exitCode: 128,
		} satisfies GitResult;
		const diff = await gitDiff(homeDir, "demo", "a.txt");
		expect(diff.after).toBeDefined();
		expect(diff.status).toBe("M");
		expect(diff.oldPath).toBeUndefined();
	});

	test("with nothing killed, the same calls answer", async () => {
		expect((await gitStatus(homeDir, "demo", { hidden: false })).repo).toBe(true);
		expect((await gitDiff(homeDir, "demo", "a.txt")).before).toBeDefined();
		await expect(
			baselineDiff(homeDir, "demo", baseline, "a.txt"),
		).resolves.toBeDefined();
	});
});
