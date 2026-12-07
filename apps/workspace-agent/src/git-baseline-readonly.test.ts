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
import { afterAll, beforeAll, expect, test } from "vitest";
import { baselineDiff, baselineStatus, recordBaseline } from "./git-baseline.js";

const run = promisify(execFile);

// The session review is a read: it runs nothing the repository names and
// moves no ref or index byte (SPEC.md §12.6, §12.7, §24.2).

let homeDir: string;
let ran: string;

/** Git with an identity and no background maintenance. */
async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await run(
		"git",
		[
			"-c",
			"user.name=T",
			"-c",
			"user.email=t@example.com",
			"-c",
			"maintenance.auto=false",
			...args,
		],
		{ cwd },
	);
	return stdout;
}

/** A file with new content of the same size and an old mtime, so Git must hash it. */
async function rewrite(path: string, content: string): Promise<void> {
	await writeFile(path, content);
	const old = new Date("2001-01-01T00:00:00Z");
	await utimes(path, old, old);
}

/** HEAD, every ref and the index, byte for byte. */
async function state(dir: string): Promise<string> {
	const gitDir = (await git(dir, "rev-parse", "--absolute-git-dir")).trim();
	const refs = await git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
	const head = await readFile(join(gitDir, "HEAD"), "utf8");
	const index = await readFile(join(gitDir, "index"));
	return `${head}${refs}${index.toString("base64")}`;
}

beforeAll(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-baseline-readonly-"));
	ran = join(homeDir, "ran");
});

afterAll(async () => {
	await rm(homeDir, { recursive: true, force: true });
});

test("the session review runs no repository filter and changes no ref or index", async () => {
	const counter = join(homeDir, "count.sh");
	await writeFile(counter, `#!/bin/sh\necho "$0 $*" >> '${ran}'\ncat\n`);
	await chmod(counter, 0o755);

	const upstream = join(homeDir, "upstream");
	await mkdir(upstream);
	await git(upstream, "init", "-q", "--initial-branch=main");
	await writeFile(join(upstream, ".gitattributes"), "*.txt filter=inner\n");
	await writeFile(join(upstream, "s.txt"), "hi\n");
	await git(upstream, "add", "-A");
	await git(upstream, "commit", "-q", "-m", "init");

	const project = join(homeDir, "projects", "alpha");
	await mkdir(project, { recursive: true });
	await git(project, "init", "-q", "--initial-branch=main");
	await writeFile(
		join(project, ".gitattributes"),
		"a.txt filter=plain\nb.txt filter=proc\n*.txt diff=conv\n",
	);
	await writeFile(join(project, "a.txt"), "hi\n");
	await writeFile(join(project, "b.txt"), "hi\n");
	await git(project, "add", "-A");
	await git(project, "commit", "-q", "-m", "init");
	await git(
		project,
		"-c",
		"protocol.file.allow=always",
		"submodule",
		"add",
		"-q",
		upstream,
		"sub",
	);
	await git(project, "commit", "-q", "-m", "sub");
	const { baselineObjectId } = await recordBaseline(project);
	expect(baselineObjectId).toMatch(/^[0-9a-f]{40}$/);
	const objectId = baselineObjectId ?? "";

	// Arm every executable the repository could name, then dirty the tree.
	const settings: [string, string][] = [
		["filter.plain.clean", counter],
		["filter.plain.smudge", counter],
		["filter.plain.required", "true"],
		["filter.proc.process", counter],
		["core.fsmonitor", counter],
		["diff.conv.textconv", counter],
		["diff.external", counter],
		["core.pager", counter],
	];
	for (const [key, value] of settings) {
		await git(project, "config", key, value);
	}
	await git(join(project, "sub"), "config", "filter.inner.clean", counter);
	const hooks = join(project, ".git", "hooks");
	await mkdir(hooks, { recursive: true });
	for (const hook of ["post-index-change", "reference-transaction"]) {
		await writeFile(join(hooks, hook), `#!/bin/sh\n'${counter}' < /dev/null\n`);
		await chmod(join(hooks, hook), 0o755);
	}
	await rewrite(join(project, "a.txt"), "ho\n");
	await rewrite(join(project, "b.txt"), "ho\n");
	await rewrite(join(project, "sub", "s.txt"), "ho\n");

	const before = await state(project);
	const status = await baselineStatus(homeDir, "alpha", objectId);
	expect(status.entries.map((entry) => entry.path)).toEqual(
		expect.arrayContaining(["a.txt", "b.txt"]),
	);
	await baselineDiff(homeDir, "alpha", objectId, "a.txt");
	await baselineDiff(homeDir, "alpha", objectId, "b.txt");
	expect(await readFile(ran, "utf8").catch(() => "")).toBe("");
	expect(await state(project)).toBe(before);
});
