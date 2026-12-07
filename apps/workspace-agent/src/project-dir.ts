/**
 * Projects opened as directory handles (SPEC.md §7.6, §24.6). `~/projects`
 * is opened once per operation and checked: a real directory, not a link,
 * owned by the agent's user. A project is then opened from that handle,
 * never through a link, and every later step starts from a held handle
 * through `/proc/self/fd/<n>`, so renaming or replacing a folder on the way
 * cannot redirect an operation that has already begun. Node has no
 * `openat2`; the `/proc/self/fd` path plus `O_NOFOLLOW` on each component
 * gives the same confinement one step at a time.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { type BigIntStats, constants, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { PROJECT_SLUG_PATTERN } from "@portikus/contracts";
import type { FastifyReply, FastifyRequest, HookHandlerDoneFunction } from "fastify";
import { AgentFailure, errorCode } from "./errors.js";

/**
 * Linux's O_PATH, which Node does not export: a handle that names a folder
 * without opening it for reading, so a folder the user may search but not
 * list can still be walked, as a path lookup could.
 */
const O_PATH = 0o10000000;

const OPEN_DIRECTORY = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
 * The header a project-scoped request uses to name the directory identity
 * it expects, in the form a listing reports (SPEC.md §7.6).
 */
export const DIRECTORY_ID_HEADER = "x-portikus-directory-id";

export function projectsDir(homeDir: string): string {
	return join(homeDir, "projects");
}

/**
 * The path the kernel resolves from an open directory: the directory itself,
 * or one name directly inside it. Only the last name is looked up, so no
 * folder above it can be swapped in between.
 */
export function fdPath(dir: FileHandle, name = ""): string {
	return name === "" ? `/proc/self/fd/${dir.fd}` : `/proc/self/fd/${dir.fd}/${name}`;
}

/** Hold the folder at `path`, which the caller trusts, to walk on from it. */
export function openDirectory(path: string): Promise<FileHandle> {
	return open(path, O_PATH | constants.O_DIRECTORY);
}

/** Open the directory `name` directly inside `parent`; a link there is refused (ENOTDIR). */
export function openDirAt(parent: FileHandle, name: string): Promise<FileHandle> {
	return open(fdPath(parent, name), OPEN_DIRECTORY);
}

/** The entry `name` inside `parent`, unfollowed, or null when there is none. */
export async function lstatAt(parent: FileHandle, name: string): Promise<Stats | null> {
	try {
		return await lstat(fdPath(parent, name));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return null;
		throw error;
	}
}

function unsafeRoot(): AgentFailure {
	return new AgentFailure("INTERNAL", "the projects folder is not a plain folder");
}

/**
 * `~/projects`, created when missing, refused unless it is a real directory
 * owned by the agent's user. A link there would move every project.
 */
export async function openProjectsRoot(homeDir: string): Promise<FileHandle> {
	const path = projectsDir(homeDir);
	let root: FileHandle;
	try {
		await mkdir(path, { recursive: true });
		root = await open(path, OPEN_DIRECTORY);
	} catch {
		throw unsafeRoot();
	}
	if ((await root.stat()).uid !== process.getuid?.()) {
		await root.close();
		throw unsafeRoot();
	}
	return root;
}

export function checkSlug(slug: string): void {
	if (!PROJECT_SLUG_PATTERN.test(slug)) {
		throw new AgentFailure("INVALID_SLUG", "invalid project slug");
	}
}

/** What sits at a slug in the projects root, without following it. */
export async function slugEntry(
	root: FileHandle,
	slug: string,
): Promise<"missing" | "link" | "directory" | "other"> {
	const info = await lstatAt(root, slug);
	if (!info) return "missing";
	if (info.isSymbolicLink()) return "link";
	return info.isDirectory() ? "directory" : "other";
}

function leavesProjects(): AgentFailure {
	return new AgentFailure("INVALID_SLUG", "project path leaves the projects directory");
}

function notFound(): AgentFailure {
	return new AgentFailure("PROJECT_NOT_FOUND", "no such project");
}

/** The expected identity a request named, if any; set by the hook below. */
const expectedDirectory = new AsyncLocalStorage<{ slug: string; id: string }>();

/**
 * A route hook: when a project-scoped request names the directory identity
 * it expects, every project opened for that slug in the request must carry
 * it. The check happens on the handle the operation then uses.
 */
export function expectDirectoryIdentity(
	request: FastifyRequest,
	_reply: FastifyReply,
	done: HookHandlerDoneFunction,
): void {
	const id = request.headers[DIRECTORY_ID_HEADER];
	const slug = (request.params as { slug?: unknown } | undefined)?.slug;
	if (typeof id !== "string" || typeof slug !== "string") {
		done();
		return;
	}
	expectedDirectory.run({ slug, id }, done);
}

/**
 * A directory's identity: its inode number and creation time, both of which
 * `mv` keeps (SPEC.md §7.6). The inode alone is not enough: a filesystem
 * hands a freed inode straight back, so a folder deleted and made again at
 * the same name would otherwise pass for the original. The creation time is
 * 0 where the filesystem does not record one.
 */
export async function identityOf(dir: FileHandle): Promise<string> {
	const info: BigIntStats = await dir.stat({ bigint: true });
	return `${info.ino}:${info.birthtimeNs}`;
}

/**
 * Whether an expected identity names the directory whose identity is `id`.
 * A value stored before identities carried the creation time is the inode
 * alone, and still matches its own directory until the next listing
 * rewrites it.
 */
function matchesIdentity(expected: string, id: string): boolean {
	return expected === id || (!expected.includes(":") && id.startsWith(`${expected}:`));
}

/** One project directory, held open with the projects root it was opened from. */
export class OpenProject {
	private readonly adopted: FileHandle[] = [];

	constructor(
		readonly slug: string,
		readonly root: FileHandle,
		readonly dir: FileHandle,
		readonly id: string,
	) {}

	/** Close `handle` together with the project. */
	adopt(handle: FileHandle): FileHandle {
		this.adopted.push(handle);
		return handle;
	}

	async close(): Promise<void> {
		const handles = [...this.adopted, this.dir, this.root];
		this.adopted.length = 0;
		await Promise.all(handles.map((handle) => handle.close().catch(() => {})));
	}
}

/**
 * Open the project directory directly inside a verified `~/projects`. A link
 * at the slug is refused, and so is a directory other than the one the
 * request expects (SPEC.md §7.6, §24.6).
 */
export async function openProject(homeDir: string, slug: string): Promise<OpenProject> {
	checkSlug(slug);
	const root = await openProjectsRoot(homeDir);
	try {
		const dir = await openSlug(root, slug);
		const id = await identityOf(dir);
		const expected = expectedDirectory.getStore();
		if (expected?.slug === slug && !matchesIdentity(expected.id, id)) {
			await dir.close();
			throw notFound();
		}
		return new OpenProject(slug, root, dir, id);
	} catch (error) {
		await root.close();
		throw error;
	}
}

async function openSlug(root: FileHandle, slug: string): Promise<FileHandle> {
	try {
		return await openDirAt(root, slug);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") throw notFound();
		if (code === "ENOTDIR" || code === "ELOOP") {
			if ((await slugEntry(root, slug)) === "link") throw leavesProjects();
			throw notFound();
		}
		throw error;
	}
}

/** Run `work` on the open project and close it afterwards. */
export async function withProject<T>(
	homeDir: string,
	slug: string,
	work: (project: OpenProject) => Promise<T>,
): Promise<T> {
	const project = await openProject(homeDir, slug);
	try {
		return await work(project);
	} finally {
		await project.close();
	}
}
