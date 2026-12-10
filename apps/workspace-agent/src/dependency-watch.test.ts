import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";

const created: Array<{
	root: string;
	options: { depth: number; ignored: (path: string) => boolean };
}> = [];

vi.mock("chokidar", () => ({
	watch: (root: string, options: never) => {
		created.push({ root, options });
		return Object.assign(new EventEmitter(), { close: async () => {} });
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
