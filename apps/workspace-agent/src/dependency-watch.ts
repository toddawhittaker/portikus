/**
 * Created and deleted entries where package installs land, for a language
 * server (SPEC.md §13.6). The project watcher skips generated folders
 * (SPEC.md §11.4), so without this a server never hears that `npm install`
 * or `pip install` added the package an import was missing.
 *
 * Only the folders on a route are watched, never a package's own tree: the
 * cost is one inotify watch per folder on the way to the packages, a
 * handful, however many packages are installed.
 */
import { relative, sep } from "node:path";
import { FS_EVENT_BATCH_MS } from "@portikus/contracts";
import { type FSWatcher, watch } from "chokidar";
import type { FastifyBaseLogger } from "fastify";

/** One folder name test per level below the project root. */
export type DependencyRoute = ReadonlyArray<(name: string) => boolean>;

const named =
	(wanted: string) =>
	(name: string): boolean =>
		name === wanted;
const anyName = (): boolean => true;
const scoped = (name: string): boolean => name.startsWith("@");

/** `node_modules/<package>` and `node_modules/@scope/<package>`. */
export const NODE_PACKAGES: readonly DependencyRoute[] = [
	[named("node_modules"), (name) => !scoped(name)],
	[named("node_modules"), scoped, anyName],
];

/** The project's virtual environment, the same two names its PATH uses. */
export const PYTHON_PACKAGES: readonly DependencyRoute[] = [
	[
		(name) => name === ".venv" || name === "venv",
		named("lib"),
		(name) => name.startsWith("python"),
		named("site-packages"),
		anyName,
	],
];

/** LSP's FileChangeType. */
export type FileChangeType = 1 | 2 | 3;

const CHANGE_TYPE: Record<string, FileChangeType> = {
	add: 1,
	addDir: 1,
	change: 2,
	unlink: 3,
	unlinkDir: 3,
};

/** True for a path off the route or below its last level. */
function offRoute(root: string, route: DependencyRoute, path: string): boolean {
	const rel = relative(root, path);
	if (rel === "") return false;
	const names = rel.split(sep);
	return (
		names.length > route.length ||
		!names.every((name, index) => route[index]?.(name) === true)
	);
}

/**
 * Watch `root` along `routes` and report batches of changes, keyed by the
 * path relative to `root`. Returns the function that stops watching.
 */
export function watchDependencies(
	root: string,
	routes: readonly DependencyRoute[],
	onChanges: (changes: Map<string, FileChangeType>) => void,
	log: FastifyBaseLogger,
): () => void {
	// A server with no routes (a linter) has no installs to hear about.
	if (routes.length === 0) return () => {};
	let pending = new Map<string, FileChangeType>();
	let timer: NodeJS.Timeout | null = null;
	let stopped = false;
	const flush = (): void => {
		timer = null;
		const changes = pending;
		pending = new Map();
		if (!stopped && changes.size > 0) onChanges(changes);
	};
	const stop = (): void => {
		stopped = true;
		if (timer !== null) clearTimeout(timer);
		void watcher.close().catch(() => {});
	};
	// One watcher for every route: its depth reaches the longest route and
	// anything off all of them is ignored, which keeps the packages themselves
	// from being watched.
	const watcher: FSWatcher = watch(root, {
		ignoreInitial: true,
		followSymlinks: false,
		depth: Math.max(...routes.map((route) => route.length)) - 1,
		ignored: (path: string) => routes.every((route) => offRoute(root, route, path)),
	});
	watcher.on("all", (event, path) => {
		const type = CHANGE_TYPE[event];
		const rel = relative(root, path);
		if (type === undefined || rel === "") return;
		// A later event for the same path is the one that holds.
		pending.delete(rel);
		pending.set(rel, type);
		if (timer === null) {
			timer = setTimeout(flush, FS_EVENT_BATCH_MS);
			timer.unref();
		}
	});
	watcher.on("error", (error) => {
		// Code help goes on without these events; the path is never logged.
		const code = (error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN";
		log.warn({ code }, "dependency watcher failed");
		stop();
	});
	return stop;
}
