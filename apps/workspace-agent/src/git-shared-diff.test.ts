/**
 * A shared diff reads the working-tree side through the handle its walk
 * opened (SPEC.md §24.6): a name the owner swaps for a symbolic or hard link
 * to a hidden file after the walk has checked it answers as missing or is
 * refused, and the hidden bytes never reach the reader.
 */
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AgentFailure } from "./errors.js";
import { gitDiff } from "./git.js";

const SLUG = "alpha";
const SECRET = "API_KEY=hidden-value";

/** Run after a lookup of `notes.txt` returns; each test arms the swap it needs. */
let afterLookup: ((options: { follow: boolean }) => Promise<void>) | null = null;

vi.mock("./beneath.js", async (original) => {
	const real = await original<typeof import("./beneath.js")>();
	return {
		...real,
		locate: async (...args: Parameters<typeof real.locate>) => {
			const found = await real.locate(...args);
			if (args[1] === "notes.txt" && afterLookup) await afterLookup(args[2]);
			return found;
		},
	};
});

/** The shared diff of `notes.txt`, or null when it was refused. */
async function sharedDiff(): Promise<Awaited<ReturnType<typeof gitDiff>> | null> {
	try {
		return await gitDiff(homeDir, SLUG, "notes.txt", { noLinks: true });
	} catch (error) {
		if (error instanceof AgentFailure) return null;
		throw error;
	}
}

let homeDir: string;
let project: string;

beforeEach(async () => {
	homeDir = await mkdtemp(join(tmpdir(), "portikus-shared-diff-"));
	project = join(homeDir, "projects", SLUG);
	await mkdir(project, { recursive: true });
	await writeFile(join(project, ".env"), SECRET);
	await writeFile(join(project, "notes.txt"), "plain notes\n");
});

afterEach(async () => {
	afterLookup = null;
	await rm(homeDir, { recursive: true, force: true });
});

const SWAPS = {
	"a symbolic link": () => symlink(".env", join(project, "notes.txt")),
	"a hard link": () => link(join(project, ".env"), join(project, "notes.txt")),
};

describe.each(Object.entries(SWAPS))("a name swapped for %s to .env", (_, swap) => {
	async function swapOnce(): Promise<void> {
		afterLookup = null;
		await rm(join(project, "notes.txt"));
		await swap();
	}

	test("after the first lookup is never read", async () => {
		afterLookup = swapOnce;
		const diff = await sharedDiff();
		expect(diff?.after ?? null).toBeNull();
		expect(JSON.stringify(diff)).not.toContain("hidden-value");
	});

	test("between the last lookup and the open is never read", async () => {
		afterLookup = async ({ follow }) => {
			if (follow) await swapOnce();
		};
		const diff = await sharedDiff();
		expect(diff?.after ?? null).toBeNull();
		expect(JSON.stringify(diff)).not.toContain("hidden-value");
	});
});

test("the owner's diff of an unswapped file reads it", async () => {
	const diff = await gitDiff(homeDir, SLUG, "notes.txt");
	expect(diff.after).toBe("plain notes\n");
});
