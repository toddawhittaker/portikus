/**
 * A diff lists the repository's filters once and reuses the overrides for
 * every Git read it makes; commands that read no file content skip the
 * listing (SPEC.md §12.6, §24.2).
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { gitDiff } from "./git.js";
import { readGit, runGit } from "./git-runner.js";

const spawned = vi.hoisted(() => [] as string[][]);

vi.mock("node:child_process", async (original) => {
	const real = await original<typeof import("node:child_process")>();
	return {
		...real,
		spawn: ((command: string, args: string[], options: object) => {
			spawned.push(args);
			return real.spawn(command, args, options);
		}) as typeof real.spawn,
	};
});

const SLUG = "alpha";
let homeDir: string;
let project: string;

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-git-runner-"));
	project = join(homeDir, "projects", SLUG);
	await mkdir(project, { recursive: true });
	const git = (args: string[]) =>
		execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e", ...args], {
			cwd: project,
		});
	git(["init", "--initial-branch=main"]);
	await writeFile(join(project, "a.txt"), "one\n");
	git(["add", "a.txt"]);
	git(["commit", "-m", "init"]);
	await writeFile(join(project, "a.txt"), "two\n");
});

afterAll(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

function listings(): number {
	return spawned.filter((args) => args.includes("--get-regexp")).length;
}

test("a diff lists the filters once for all of its Git reads", async () => {
	spawned.length = 0;
	const diff = await gitDiff(homeDir, SLUG, "a.txt");
	expect(diff.before).toBe("one\n");
	expect(diff.after).toBe("two\n");
	expect(listings()).toBe(1);
});

test("rev-parse and cat-file -t run without a filter listing", async () => {
	spawned.length = 0;
	expect((await readGit(["rev-parse", "--verify", "HEAD"], project, 4096)).ok).toBe(
		true,
	);
	expect((await readGit(["cat-file", "-t", "HEAD:a.txt"], project, 4096)).ok).toBe(
		true,
	);
	expect(listings()).toBe(0);
	expect(spawned).toHaveLength(2);
});

test("any other read lists the filters first", async () => {
	spawned.length = 0;
	expect((await readGit(["cat-file", "-p", "HEAD:a.txt"], project, 4096)).ok).toBe(
		true,
	);
	expect(listings()).toBe(1);
});

test("git and the drivers a repository names get the student's environment, not the agent's NODE_ENV", async () => {
	vi.stubEnv("NODE_ENV", "production");
	try {
		// A shell alias stands in for a diff or textconv driver the repository configures.
		const result = await runGit(["showenv"], project, 1 << 20, undefined, {
			config: ["alias.showenv=!env"],
		});
		expect(result.ok).toBe(true);
		const env = result.stdout.toString();
		expect(env).not.toMatch(/^NODE_ENV=/m);
		expect(env).toMatch(/^GIT_TERMINAL_PROMPT=0$/m);
		expect(env).toMatch(/^PATH=/m);
	} finally {
		vi.unstubAllEnvs();
	}
});
