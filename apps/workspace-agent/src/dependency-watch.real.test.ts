import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { FS_EVENT_BATCH_MS } from "@portikus/contracts";
import type { FSWatcher } from "chokidar";
import { afterEach, expect, test, vi } from "vitest";
import {
	type FileChangeType,
	NODE_PACKAGES,
	PYTHON_PACKAGES,
	watchDependencies,
} from "./dependency-watch.js";

const created = vi.hoisted((): FSWatcher[] => []);

// The real chokidar, with each watcher it makes kept so its folders can be read.
vi.mock("chokidar", async (importOriginal) => {
	const real = await importOriginal<typeof import("chokidar")>();
	return {
		...real,
		watch: (...args: Parameters<typeof real.watch>) => {
			const watcher = real.watch(...args);
			created.push(watcher);
			return watcher;
		},
	};
});

// These tests use the real chokidar: what matters (SPEC.md §13.6) is how many
// folders the OS is asked to watch, which a mock cannot show.

const log = { warn: () => {} } as never;
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true });
	}
});

async function project(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "portikus-depwatch-"));
	roots.push(root);
	for (let index = 0; index < 60; index++) {
		await mkdir(join(root, "node_modules", `pkg-${index}`, "lib"), {
			recursive: true,
		});
	}
	for (const scope of ["@types", "@babel"]) {
		for (let index = 0; index < 10; index++) {
			await mkdir(join(root, "node_modules", scope, `pkg-${index}`, "lib"), {
				recursive: true,
			});
		}
	}
	for (let index = 0; index < 30; index++) {
		await mkdir(
			join(root, ".venv", "lib", "python3.12", "site-packages", `pkg${index}`),
			{ recursive: true },
		);
	}
	await mkdir(join(root, "src", "deep"), { recursive: true });
	return root;
}

const routes = [...NODE_PACKAGES, ...PYTHON_PACKAGES];

/** The folders the watchers behind `watchDependencies` hold, relative to root. */
async function watchedFolders(root: string): Promise<string[]> {
	const before = created.length;
	const stop = watchDependencies(root, routes, () => {}, log);
	const mine = created.slice(before);
	await Promise.all(
		mine.map(
			(watcher) => new Promise<void>((done) => watcher.once("ready", () => done())),
		),
	);
	const folders = new Set<string>();
	for (const watcher of mine) {
		for (const dir of Object.keys(watcher.getWatched())) {
			const rel = relative(root, dir);
			if (!rel.startsWith("..")) folders.add(rel || ".");
		}
	}
	stop();
	return [...folders].sort();
}

test("what is watched is the packages' parents and each package folder itself, never a package's contents", async () => {
	const root = await project();
	const folders = await watchedFolders(root);
	// The top of node_modules, the scope folders and the site-packages top.
	expect(folders).toContain("node_modules");
	expect(folders).toContain("node_modules/@types");
	expect(folders).toContain("node_modules/@babel");
	expect(folders).toContain(".venv/lib/python3.12/site-packages");
	// Nothing inside a package is read or watched: every package folder holds
	// a `lib` (or a nested folder) that must not appear, and the project's own
	// folders are not watched at all.
	expect(folders.filter((folder) => /pkg-?\d+\/|^src/.test(folder))).toEqual([]);
	// 60 unscoped + 20 scoped + 30 python package folders, one watch each,
	// plus the folders on the way.
	const packageFolders = folders.filter((folder) => /\/pkg-?\d+$/.test(folder));
	expect(packageFolders).toHaveLength(60 + 20 + 30);
	expect(folders).toHaveLength(packageFolders.length + 8);
});

test("creating and deleting a package folder still reports created and deleted", async () => {
	const root = await project();
	const batches: Array<Map<string, FileChangeType>> = [];
	const stop = watchDependencies(root, routes, (changes) => batches.push(changes), log);
	try {
		// Let chokidar finish its first scan before changing anything.
		await new Promise((done) => setTimeout(done, 500));
		const seen = (): Map<string, FileChangeType> =>
			new Map(batches.flatMap((batch) => [...batch]));
		const until = async (check: () => boolean): Promise<void> => {
			for (let tries = 0; tries < 100 && !check(); tries++) {
				await new Promise((done) => setTimeout(done, FS_EVENT_BATCH_MS));
			}
		};
		const folders = [
			"node_modules/new-pkg",
			"node_modules/@types/new-pkg",
			".venv/lib/python3.12/site-packages/newpkg",
		];
		for (const folder of folders) await mkdir(join(root, folder));
		await until(() => folders.every((folder) => seen().get(folder) === 1));
		for (const folder of folders) expect(seen().get(folder)).toBe(1);
		for (const folder of folders) await rm(join(root, folder), { recursive: true });
		await until(() => folders.every((folder) => seen().get(folder) === 3));
		for (const folder of folders) expect(seen().get(folder)).toBe(3);
	} finally {
		stop();
	}
});
