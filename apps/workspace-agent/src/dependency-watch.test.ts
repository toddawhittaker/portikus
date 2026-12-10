import { EventEmitter } from "node:events";
import { FS_EVENT_BATCH_MS } from "@portikus/contracts";
import { expect, test, vi } from "vitest";

const created: Array<{
	root: string;
	options: { depth: number; ignored: (path: string) => boolean };
	watcher: EventEmitter & { close: ReturnType<typeof vi.fn> };
}> = [];

vi.mock("chokidar", () => ({
	watch: (root: string, options: never) => {
		const watcher = Object.assign(new EventEmitter(), {
			close: vi.fn(async () => {}),
		});
		created.push({ root, options, watcher });
		return watcher;
	},
}));

const { NODE_PACKAGES, PYTHON_PACKAGES, watchDependencies } = await import(
	"./dependency-watch.js"
);

const log = { warn: () => {} } as never;

test("a session runs one watcher however many routes it has", () => {
	created.length = 0;
	const stop = watchDependencies("/work/alpha", NODE_PACKAGES, () => {}, log);
	expect(created).toHaveLength(1);
	stop();
});

test("the one watcher is as deep as the longest route and ignores what is off every route", () => {
	created.length = 0;
	const root = "/work/alpha";
	const stop = watchDependencies(root, NODE_PACKAGES, () => {}, log);
	const { options } = created[0] as (typeof created)[number];
	expect(options.depth).toBe(2);
	const ignored = (rel: string) => options.ignored(`${root}/${rel}`);
	expect(ignored("node_modules")).toBe(false);
	expect(ignored("node_modules/left-pad")).toBe(false);
	expect(ignored("node_modules/@types")).toBe(false);
	expect(ignored("node_modules/@types/node")).toBe(false);
	// Inside a package, off the project's other folders, and below the routes.
	expect(ignored("node_modules/left-pad/index.js")).toBe(true);
	expect(ignored("src")).toBe(true);
	expect(ignored("package-lock.json")).toBe(true);
	expect(ignored("node_modules/@types/node/index.d.ts")).toBe(true);
	stop();
});

test("a python route is watched to its package folders only", () => {
	created.length = 0;
	const root = "/work/alpha";
	const stop = watchDependencies(root, PYTHON_PACKAGES, () => {}, log);
	expect(created).toHaveLength(1);
	const { options } = created[0] as (typeof created)[number];
	expect(options.depth).toBe(4);
	expect(options.ignored(`${root}/.venv/lib/python3.12/site-packages/six.py`)).toBe(
		false,
	);
	expect(
		options.ignored(`${root}/.venv/lib/python3.12/site-packages/requests/x.py`),
	).toBe(true);
	stop();
});

test("a server with no routes watches nothing", () => {
	created.length = 0;
	const stop = watchDependencies("/work/alpha", [], () => {}, log);
	expect(created).toHaveLength(0);
	stop();
});

test("events are batched by path, the last one holding, and reported relative to the root", () => {
	vi.useFakeTimers();
	try {
		created.length = 0;
		const root = "/work/alpha";
		const seen: Array<Map<string, number>> = [];
		const stop = watchDependencies(
			root,
			NODE_PACKAGES,
			(changes) => seen.push(changes),
			log,
		);
		const { watcher } = created[0] as (typeof created)[number];
		watcher.emit("all", "addDir", `${root}/node_modules/left-pad`);
		watcher.emit("all", "unlinkDir", `${root}/node_modules/left-pad`);
		watcher.emit("all", "addDir", `${root}/node_modules/@types`);
		// The root itself and events of other kinds are not changes.
		watcher.emit("all", "addDir", root);
		watcher.emit("all", "ready", `${root}/node_modules`);
		expect(seen).toHaveLength(0);
		vi.advanceTimersByTime(FS_EVENT_BATCH_MS);
		expect(seen).toHaveLength(1);
		expect([...(seen[0] as Map<string, number>)]).toEqual([
			["node_modules/left-pad", 3],
			["node_modules/@types", 1],
		]);
		stop();
	} finally {
		vi.useRealTimers();
	}
});

test("a watcher error stops the watch and logs only the error code", () => {
	vi.useFakeTimers();
	try {
		created.length = 0;
		const root = "/work/alpha";
		const warn = vi.fn();
		const seen: unknown[] = [];
		watchDependencies(root, NODE_PACKAGES, (changes) => seen.push(changes), {
			warn,
		} as never);
		const { watcher } = created[0] as (typeof created)[number];
		watcher.emit("all", "addDir", `${root}/node_modules/left-pad`);
		watcher.emit(
			"error",
			Object.assign(new Error(`${root} is gone`), { code: "ENOSPC" }),
		);
		expect(warn).toHaveBeenCalledWith({ code: "ENOSPC" }, "dependency watcher failed");
		expect(watcher.close).toHaveBeenCalledTimes(1);
		// What was waiting is not reported after the stop.
		vi.advanceTimersByTime(FS_EVENT_BATCH_MS * 2);
		expect(seen).toHaveLength(0);
	} finally {
		vi.useRealTimers();
	}
});
