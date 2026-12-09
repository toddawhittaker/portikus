import {
	link,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { afterWrite } from "./files-route.js";
import { PORTIKUS_IGNORE_LINES } from "./project-files.js";

/** Run once, just before the next folder listing; a test arms it to swap a folder. */
const beforeList = vi.hoisted(() => ({ run: null as (() => Promise<void>) | null }));

vi.mock("node:fs/promises", async (original) => {
	const real = await original<typeof import("node:fs/promises")>();
	return {
		...real,
		readdir: async (...args: Parameters<typeof real.readdir>) => {
			const run = beforeList.run;
			beforeList.run = null;
			await run?.();
			return real.readdir(...args);
		},
	};
});

let home: string;
let project: string;
const warn = vi.fn();
const log = { warn } as unknown as FastifyBaseLogger;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "portikus-after-write-"));
	project = join(home, "projects", "demo");
	await mkdir(join(project, ".git"), { recursive: true });
	warn.mockClear();
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

const exclude = () => join(project, ".git", "info", "exclude");

// SPEC.md §7.2: an older Git project gets the exclude lines on its first
// write under .portikus/.
test("a write under .portikus/ adds the Git exclude lines", async () => {
	await afterWrite(log, home, "demo", ".portikus/notes.md");
	const text = await readFile(exclude(), "utf8");
	expect(text).toContain(PORTIKUS_IGNORE_LINES[0]);
});

test("a write elsewhere leaves the exclude file alone", async () => {
	await afterWrite(log, home, "demo", "src/index.ts");
	await expect(readFile(exclude(), "utf8")).rejects.toThrow();
});

// SPEC.md §9.6: pastes older than 7 days go on the next paste in that project.
test("a paste removes pastes past the 7-day cap and keeps newer ones", async () => {
	const pastes = join(project, ".portikus", "pastes");
	await mkdir(pastes, { recursive: true });
	const old = "2026-01-01T00-00-00.png";
	const fresh = "2026-10-01T00-00-00.png";
	await writeFile(join(pastes, old), "x");
	await writeFile(join(pastes, fresh), "x");
	const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
	await utimes(join(pastes, old), eightDaysAgo, eightDaysAgo);

	await afterWrite(log, home, "demo", `.portikus/pastes/${fresh}`);

	expect(await readdir(pastes)).toEqual([fresh]);
});

test("a failure is logged and never thrown", async () => {
	await expect(
		afterWrite(log, home, "Not A Slug", ".portikus/x"),
	).resolves.toBeUndefined();
	expect(warn).toHaveBeenCalledOnce();
});

// SPEC.md §24.6: the maintenance after a .portikus/ write stays inside the
// project, whatever links the project holds.
test("a .git/info linked out of the project is never read or written", async () => {
	const other = join(home, "projects", "other", ".git", "info");
	await mkdir(other, { recursive: true });
	await writeFile(join(other, "exclude"), "theirs\n");
	await symlink(other, join(project, ".git", "info"));
	await afterWrite(log, home, "demo", ".portikus/notes.md");
	expect(await readFile(join(other, "exclude"), "utf8")).toBe("theirs\n");
});

test("an exclude file linked out of the project is never written", async () => {
	const outside = join(home, "outside-exclude");
	await writeFile(outside, "theirs\n");
	await mkdir(join(project, ".git", "info"));
	await symlink(outside, exclude());
	await afterWrite(log, home, "demo", ".portikus/notes.md");
	expect(await readFile(outside, "utf8")).toBe("theirs\n");
});

test("a .git linked out of the project is never written", async () => {
	const other = join(home, "projects", "other", ".git");
	await mkdir(join(other, "info"), { recursive: true });
	await rm(join(project, ".git"), { recursive: true });
	await symlink(other, join(project, ".git"));
	await afterWrite(log, home, "demo", ".portikus/notes.md");
	await expect(readdir(join(other, "info"))).resolves.toEqual([]);
});

test("a pastes folder swapped for a link mid-cleanup never deletes outside the project", async () => {
	const pastes = join(project, ".portikus", "pastes");
	await mkdir(pastes, { recursive: true });
	const outside = join(home, "elsewhere");
	await mkdir(join(outside, "2026-01-01T00-00-01"), { recursive: true });
	const name = "2026-01-01T00-00-00.png";
	const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
	for (const file of [
		join(outside, name),
		join(outside, "2026-01-01T00-00-01", "a.png"),
	]) {
		await writeFile(file, "theirs");
		await utimes(file, eightDaysAgo, eightDaysAgo);
	}
	await utimes(join(outside, "2026-01-01T00-00-01"), eightDaysAgo, eightDaysAgo);
	beforeList.run = async () => {
		await rename(pastes, join(project, ".portikus", "held"));
		await symlink(outside, pastes);
	};
	await afterWrite(log, home, "demo", ".portikus/pastes/2026-10-01T00-00-00.png");
	expect((await readdir(outside)).sort()).toEqual([name, "2026-01-01T00-00-01"]);
	expect(await readdir(join(outside, "2026-01-01T00-00-01"))).toEqual(["a.png"]);
});

test("an exclude file hard-linked to another file is never written", async () => {
	const outside = join(home, "outside-exclude");
	await writeFile(outside, "theirs\n");
	await mkdir(join(project, ".git", "info"));
	await link(outside, exclude());
	await afterWrite(log, home, "demo", ".portikus/notes.md");
	expect(await readFile(outside, "utf8")).toBe("theirs\n");
});
