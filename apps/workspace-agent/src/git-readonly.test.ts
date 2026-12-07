import { execFile } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { gitDiff, gitStatus, showFromHead, showFromRev } from "./git.js";

const execFileAsync = promisify(execFile);

const SLUG = "alpha";

/** A committer identity and no background maintenance, as in git.test.ts. */
const GIT_ENV = {
	GIT_AUTHOR_NAME: "Test",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test",
	GIT_COMMITTER_EMAIL: "test@example.com",
	GIT_CONFIG_COUNT: "1",
	GIT_CONFIG_KEY_0: "maintenance.auto",
	GIT_CONFIG_VALUE_0: "false",
};

let homeDir: string;
let project: string;
let counter: string;
let script: string;

async function git(args: string[], cwd: string): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		env: { ...process.env, ...GIT_ENV },
	});
	return stdout;
}

async function invocations(): Promise<string> {
	return readFile(counter, "utf8").catch(() => "");
}

beforeAll(async () => {
	Object.assign(process.env, GIT_ENV);
	homeDir = await mkdtemp(join(tmpdir(), "portikus-git-readonly-"));
	counter = join(homeDir, "invocations");
	// Harmless: it notes that it ran, then passes its input through.
	script = join(homeDir, "count.sh");
	await writeFile(script, `#!/bin/sh\necho "$0 $*" >> '${counter}'\ncat\n`);
	await chmod(script, 0o755);
});

afterAll(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

beforeEach(async () => {
	await rm(join(homeDir, "projects"), { recursive: true, force: true, maxRetries: 5 });
	await rm(counter, { force: true });
	project = join(homeDir, "projects", SLUG);
	await mkdir(project, { recursive: true });
});

/** Route every repository-supplied executable Git knows about to the counter. */
async function armRepository(dir: string): Promise<void> {
	for (const name of ["plain", "dotted.name"]) {
		await git(["config", `filter.${name}.clean`, script], dir);
		await git(["config", `filter.${name}.smudge`, script], dir);
		await git(["config", `filter.${name}.required`, "true"], dir);
	}
	await git(["config", "filter.proc.process", script], dir);
	await git(["config", "core.fsmonitor", script], dir);
	await git(["config", "diff.conv.textconv", script], dir);
	await git(["config", "diff.external", script], dir);
	await git(["config", "core.pager", script], dir);
	const hooks = join(dir, ".git", "hooks");
	await mkdir(hooks, { recursive: true });
	for (const hook of ["post-index-change", "post-checkout", "reference-transaction"]) {
		await writeFile(join(hooks, hook), `#!/bin/sh\n'${script}' < /dev/null\n`);
		await chmod(join(hooks, hook), 0o755);
	}
}

/**
 * Rewrite a tracked file with content of the same size and an older mtime,
 * so Git cannot trust the index stat data and must hash the file, which is
 * when it would run a clean filter.
 */
async function touchSameSize(path: string, content: string): Promise<void> {
	await writeFile(path, content);
	const old = new Date("2001-01-01T00:00:00Z");
	await utimes(path, old, old);
}

/** The refs and the index file of a work tree, byte for byte. */
async function snapshot(dir: string): Promise<{ refs: string; index: Buffer }> {
	const refs = await git(["for-each-ref", "--format=%(refname) %(objectname)"], dir);
	const gitDir = (await git(["rev-parse", "--absolute-git-dir"], dir)).trim();
	const head = await readFile(join(gitDir, "HEAD"), "utf8");
	const index = await readFile(join(gitDir, "index"));
	return { refs: `${head}\n${refs}`, index };
}

test("status and diff do not execute repository filters", async () => {
	await git(["init", "--initial-branch=main"], project);
	await writeFile(
		join(project, ".gitattributes"),
		"a.txt filter=plain\nb.txt filter=dotted.name\nc.txt filter=proc\n*.txt diff=conv\n",
	);
	for (const name of ["a.txt", "b.txt", "c.txt"]) {
		await writeFile(join(project, name), "hi\n");
	}
	await git(["add", "-A"], project);
	await git(["commit", "-m", "init"], project);

	// A submodule whose own config names a filter the superproject never lists.
	const upstream = join(homeDir, "upstream");
	await rm(upstream, { recursive: true, force: true });
	await mkdir(upstream);
	await git(["init", "--initial-branch=main"], upstream);
	await writeFile(join(upstream, ".gitattributes"), "*.txt filter=inner\n");
	await writeFile(join(upstream, "s.txt"), "hi\n");
	await git(["add", "-A"], upstream);
	await git(["commit", "-m", "init"], upstream);
	await git(
		["-c", "protocol.file.allow=always", "submodule", "add", upstream, "sub"],
		project,
	);
	await git(["commit", "-m", "sub"], project);
	const sub = join(project, "sub");
	await git(["config", "filter.inner.clean", script], sub);
	await touchSameSize(join(sub, "s.txt"), "ho\n");

	await armRepository(project);
	for (const name of ["a.txt", "b.txt", "c.txt"]) {
		await touchSameSize(join(project, name), "ho\n");
	}
	const head = (await git(["rev-parse", "HEAD"], project)).trim();

	const before = await snapshot(project);
	const beforeSub = await snapshot(sub);

	const reads: Array<() => Promise<unknown>> = [
		() => gitStatus(homeDir, SLUG, { hidden: false }),
		() => gitStatus(homeDir, SLUG, { hidden: true }),
		() => gitDiff(homeDir, SLUG, "a.txt"),
		() => gitDiff(homeDir, SLUG, "b.txt"),
		() => gitDiff(homeDir, SLUG, "c.txt"),
		() => showFromHead(project, "a.txt"),
		() => showFromRev(project, head, "a.txt", {}),
	];
	for (const read of reads) {
		await read();
		expect(await invocations()).toBe("");
		const after = await snapshot(project);
		expect(after.refs).toBe(before.refs);
		expect(after.index.equals(before.index)).toBe(true);
		const afterSub = await snapshot(sub);
		expect(afterSub.refs).toBe(beforeSub.refs);
		expect(afterSub.index.equals(beforeSub.index)).toBe(true);
	}

	// The files still show as Git reports them without the filter.
	const status = await gitStatus(homeDir, SLUG, { hidden: false });
	const paths = status.entries.map((entry) => `${entry.y} ${entry.path}`);
	expect(paths).toEqual(expect.arrayContaining(["M a.txt", "M b.txt", "M c.txt"]));
	const diff = await gitDiff(homeDir, SLUG, "a.txt");
	expect(diff).toMatchObject({ before: "hi\n", after: "ho\n" });
	expect(await invocations()).toBe("");
});

test("a repository with an unusable filter name fails closed", async () => {
	await git(["init", "--initial-branch=main"], project);
	await writeFile(join(project, ".gitattributes"), "*.txt filter=x=y\n");
	await writeFile(join(project, "a.txt"), "hi\n");
	await git(["add", "-A"], project);
	await git(["commit", "-m", "init"], project);
	// `git -c` splits at the first `=`, so this driver cannot be blanked.
	await git(["config", "filter.x=y.clean", script], project);
	await touchSameSize(join(project, "a.txt"), "ho\n");

	await expect(gitStatus(homeDir, SLUG, { hidden: false })).rejects.toMatchObject({
		code: "GIT_FAILED",
	});
	await expect(gitDiff(homeDir, SLUG, "a.txt")).rejects.toMatchObject({
		code: "GIT_FAILED",
	});
	expect(await invocations()).toBe("");
});

test("Git's stderr reaches no agent log line", async () => {
	// Built at run time, so the marker exists nowhere in the source.
	const marker = ["stderr", "marker", String(process.pid), String(Date.now())].join(
		"-",
	);
	const lines: string[] = [];
	const collect =
		(level: string) =>
		(details: object, message: string): void => {
			lines.push(JSON.stringify({ level, details, message }));
		};
	const log = {
		trace: collect("trace"),
		debug: collect("debug"),
		info: collect("info"),
		warn: collect("warn"),
		error: collect("error"),
	};

	await git(["init", "--initial-branch=main"], project);
	await writeFile(join(project, "a.txt"), "hi\n");
	await git(["add", "-A"], project);
	await git(["commit", "-m", "init"], project);
	const head = (await git(["rev-parse", "HEAD"], project)).trim();

	// git show names the missing path in its stderr.
	await showFromHead(project, `${marker}.txt`, { log });
	await showFromRev(project, head, `${marker}.txt`, { log });
	// A bad config value makes status fail, echoing the value.
	await git(["config", "status.relativePaths", marker], project);
	await expect(gitStatus(homeDir, SLUG, { hidden: false, log })).rejects.toMatchObject({
		code: "GIT_FAILED",
	});

	expect(lines.length).toBeGreaterThan(0);
	for (const line of lines) expect(line).not.toContain(marker);
	// The failed operation and its exit status are still there.
	expect(lines.join("\n")).toContain("git status failed");
});
