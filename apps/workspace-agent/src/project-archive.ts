/**
 * Project and selection downloads as a zip (SPEC.md §11.2). The walk starts
 * from held directory handles and opens each entry from the handle of the
 * folder that holds it, without following a link, then checks the open
 * handle: a folder renamed or swapped for a link mid-walk cannot pull
 * anything from outside into the zip (SPEC.md §24.6).
 */
import { constants, type ReadStream, type Stats } from "node:fs";
import {
	type FileHandle,
	lstat,
	open,
	readdir,
	readlink,
	stat,
} from "node:fs/promises";
import { basename, dirname, relative } from "node:path";
import type { PassThrough, Readable } from "node:stream";
import { isSecretPath, MAX_DOWNLOAD_BYTES } from "@portikus/contracts";
import { ZipFile } from "yazl";
import { locate } from "./beneath.js";
import { AgentFailure, errorCode } from "./errors.js";
import { isInside } from "./inside.js";
import {
	fdPath,
	type OpenProject,
	openDirAt,
	openDirectory,
	openProject,
} from "./project-dir.js";

/** One named entry of a download: `name` inside the open `parent`, or `parent` itself when "". */
interface ArchiveItem {
	parent: FileHandle;
	name: string;
	/** The entry's name in the zip. */
	zipName: string;
	/** Its path below the project, for the secret-name rule. */
	rel: string;
}

const OPEN_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Zip the open project as a single top-level folder named after its slug
 * (SPEC.md §11.2). The caller keeps the project open until the stream closes.
 */
export function archiveOpenProject(
	project: OpenProject,
	signal: AbortSignal,
): Promise<Readable> {
	return archiveEntries(
		[{ parent: project.dir, name: "", zipName: project.slug, rel: "" }],
		signal,
		async () => {},
	);
}

/**
 * The download items for paths of the open project: the whole project for
 * one empty path, one file or folder named after itself, or a selection
 * named relative to its deepest common folder. A selected link is kept as
 * the link itself; a single named link must still lead inside the project.
 */
async function projectItems(
	project: OpenProject,
	asked: readonly string[],
): Promise<ArchiveItem[]> {
	if (asked.length <= 1) {
		const path = asked[0] ?? "";
		if (path === "")
			return [{ parent: project.dir, name: "", zipName: project.slug, rel: "" }];
		const target = await locate(project, path, { follow: false });
		if (!target.info)
			throw new AgentFailure("FILE_NOT_FOUND", "no such file or directory");
		if (target.info.isSymbolicLink()) await locate(project, path, { follow: true });
		const zipName = target.rel === "" ? project.slug : basename(target.rel);
		return [{ parent: target.parent, name: target.name, zipName, rel: target.rel }];
	}
	const found = new Map<string, Omit<ArchiveItem, "zipName">>();
	for (const path of asked) {
		const target = await locate(project, path, { follow: false });
		if (!target.info)
			throw new AgentFailure("FILE_NOT_FOUND", "no such file or directory");
		found.set(`/${target.rel}`, {
			parent: target.parent,
			name: target.name,
			rel: target.rel,
		});
	}
	const outer = outermostPaths([...found.keys()]);
	const parent = commonParent(outer);
	return outer.map((key) => {
		const item = found.get(key) as Omit<ArchiveItem, "zipName">;
		return { ...item, zipName: relative(parent, key) || project.slug };
	});
}

/** Refuse a download of these project paths over the cap, before any zipping. */
export async function checkProjectDownload(
	project: OpenProject,
	asked: readonly string[],
): Promise<void> {
	await checkItemsSize(await projectItems(project, asked));
}

/**
 * Zip paths of a project by slug. The project stays open until the stream
 * closes, and a request that named a different directory is refused.
 */
export async function archiveProjectPaths(
	homeDir: string,
	slug: string,
	asked: readonly string[],
	signal: AbortSignal,
): Promise<Readable> {
	const project = await openProject(homeDir, slug);
	let items: ArchiveItem[];
	try {
		items = await projectItems(project, asked);
	} catch (error) {
		await project.close();
		throw error;
	}
	return archiveEntries(items, signal, () => project.close());
}

/**
 * Zip one directory from its parent, so the archive holds a single top-level
 * entry named after that directory (SPEC.md §11.2). The parent is opened
 * once and the walk goes on from its handle.
 */
export async function archiveDir(dir: string, signal: AbortSignal): Promise<Readable> {
	return archivePaths(dirname(dir), [dir], signal);
}

/**
 * Zip several files and folders, named relative to their deepest common
 * directory so the archive mirrors the tree. Paths inside another selected
 * path are dropped.
 */
export function archiveSelection(
	paths: readonly string[],
	signal: AbortSignal,
): Promise<Readable> {
	const outer = outermostPaths(paths);
	return archivePaths(commonParent(outer), outer, signal);
}

async function archivePaths(
	base: string,
	paths: readonly string[],
	signal: AbortSignal,
): Promise<Readable> {
	const handles = new Map<string, FileHandle>();
	const release = async () => {
		await Promise.all([...handles.values()].map((handle) => handle.close()));
	};
	const items: ArchiveItem[] = [];
	try {
		for (const path of paths) {
			const holder = dirname(path);
			let parent = handles.get(holder);
			if (!parent) {
				parent = await openDirectory(holder);
				handles.set(holder, parent);
			}
			const zipName = relative(base, path);
			items.push({ parent, name: basename(path), zipName, rel: zipName });
		}
	} catch (error) {
		await release();
		throw error;
	}
	return archiveEntries(items, signal, release);
}

/**
 * Drop every path that sits inside another path of the list, since zip
 * would store it twice. Paths are absolute and already resolved.
 */
export function outermostPaths(paths: readonly string[]): string[] {
	const unique = [...new Set(paths)].sort();
	return unique.filter(
		(path) => !unique.some((other) => other !== path && isInside(other, path)),
	);
}

/** The deepest directory that holds every path of a non-empty list. */
export function commonParent(paths: readonly string[]): string {
	let parent = dirname(paths[0] as string);
	for (const path of paths) {
		while (parent !== "/" && !path.startsWith(`${parent}/`)) parent = dirname(parent);
	}
	return parent;
}

/**
 * Zip the items as a stream that starts at once, so a large download sends
 * its first byte long before a proxy's time-to-first-byte limit. A symlink
 * is stored as a link entry holding its target's name and is never
 * followed, so a link out of the project cannot leak what it points at
 * (SPEC.md §24.6). Any failure, or aborting `signal`, destroys the stream,
 * so the download fails instead of ending as a short zip that looks
 * complete. `release` runs once the stream has closed.
 */
async function archiveEntries(
	items: readonly ArchiveItem[],
	signal: AbortSignal,
	release: () => Promise<void>,
): Promise<Readable> {
	try {
		await checkItemsSize(items);
	} catch (error) {
		await release();
		throw error;
	}
	const zip = new ZipFile();
	const output = zip.outputStream as PassThrough;
	const fail = (error: unknown): void => {
		if (!output.destroyed)
			output.destroy(error instanceof Error ? error : new Error(String(error)));
	};
	zip.on("error", fail);
	// The caller listens for errors once it has the stream; this keeps an
	// early failure from becoming an uncaught error event before then.
	output.on("error", () => {});
	const onAbort = (): void => fail(new Error("archive aborted"));
	signal.addEventListener("abort", onAbort, { once: true });
	output.once("close", () => {
		signal.removeEventListener("abort", onAbort);
		void release().catch(() => {});
	});
	if (signal.aborted) onAbort();
	new ArchiveWalk(zip, output, fail).addAll(items).then(() => {
		if (!output.destroyed) zip.end();
	}, fail);
	return output;
}

/** Whether yazl stores `name` as it is: no backslash and no drive letter. */
function isPortableName(name: string): boolean {
	return !name.includes("\\") && !/^[A-Za-z]:/.test(name);
}

function changedUnderUs(error: unknown): boolean {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP";
}

/** Files the walk may list before the zip has read them, which bounds the folders held open. */
const MAX_AHEAD = 64;

/** A folder handle the walk shares with the file reads queued from it. */
class HeldFolder {
	private users = 1;

	constructor(
		readonly handle: FileHandle,
		/** False for a handle the caller owns and closes. */
		private readonly owned: boolean,
	) {}

	retain(): void {
		this.users += 1;
	}

	async release(): Promise<void> {
		this.users -= 1;
		if (this.users === 0 && this.owned) await this.handle.close();
	}
}

/**
 * One zip's walk, depth first in name order. The walk runs ahead of the
 * reads, recording each file's size as it lists it, while entries are
 * added to the zip one at a time in walk order. A file is opened only when
 * its turn comes, from its folder's handle, and the handle is checked; yazl
 * then fails the download if the bytes read differ from the recorded size.
 */
class ArchiveWalk {
	/** A download that ends early closes the file it was reading. */
	private readonly reading = new Set<ReadStream>();
	private adding: Promise<void> = Promise.resolve();
	private ahead = 0;
	private wake: (() => void) | null = null;

	constructor(
		private readonly zip: ZipFile,
		private readonly output: PassThrough,
		private readonly fail: (error: unknown) => void,
	) {
		output.once("close", () => {
			for (const file of this.reading) file.destroy();
			this.wake?.();
		});
	}

	async addAll(items: readonly ArchiveItem[]): Promise<void> {
		const sorted = [...items].sort((a, b) => (a.zipName < b.zipName ? -1 : 1));
		for (const item of sorted) {
			const parent = new HeldFolder(item.parent, false);
			await this.walk(parent, item);
			await parent.release();
		}
		await this.adding;
	}

	/** Add a step to the zip in walk order. */
	private queue(step: () => void | Promise<void>): void {
		this.ahead += 1;
		this.adding = this.adding.then(step).finally(() => {
			this.ahead -= 1;
			this.wake?.();
		});
		this.adding.catch(this.fail);
	}

	/** Wait while the walk is too far ahead of the zip. */
	private async room(): Promise<void> {
		while (this.ahead >= MAX_AHEAD && !this.output.destroyed) {
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
			this.wake = null;
		}
	}

	private async walk(parent: HeldFolder, item: ArchiveItem): Promise<void> {
		if (this.output.destroyed) return;
		// yazl reads a backslash as a folder separator, so `d\x` beside a
		// symlink `d` would unzip through the link; it also throws on a drive
		// letter, which would end the whole download. Such names are left out.
		if (!isPortableName(item.zipName)) return;
		if (item.name === "") {
			await this.walkFolder(parent, item);
			return;
		}
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(fdPath(parent.handle, item.name));
		} catch (error) {
			// A file removed mid-walk is left out, as the size check leaves it out.
			if (changedUnderUs(error)) return;
			throw error;
		}
		if (info.isSymbolicLink()) {
			let target: Buffer;
			try {
				target = Buffer.from(await readlink(fdPath(parent.handle, item.name)));
			} catch (error) {
				// Deleted since the lstat: left out, like a file removed mid-walk.
				if (changedUnderUs(error)) return;
				throw error;
			}
			const options = { mtime: info.mtime, mode: info.mode & 0xffff, compress: false };
			this.queue(() => this.zip.addBuffer(target, item.zipName, options));
		} else if (info.isDirectory()) {
			let dir: FileHandle;
			try {
				dir = await openDirAt(parent.handle, item.name);
			} catch (error) {
				// Swapped for a link or removed since the lstat: left out.
				if (changedUnderUs(error)) return;
				throw error;
			}
			const folder = new HeldFolder(dir, true);
			try {
				await this.walkFolder(folder, item);
			} finally {
				await folder.release();
			}
		} else if (info.isFile()) {
			await this.room();
			parent.retain();
			this.queue(async () => {
				try {
					await this.addFile(parent.handle, item, info.size);
				} finally {
					await parent.release();
				}
			});
		}
		// Sockets, FIFOs and devices hold no file content, so they are left out.
	}

	private async walkFolder(folder: HeldFolder, item: ArchiveItem): Promise<void> {
		const info = await folder.handle.stat();
		const options = { mtime: info.mtime, mode: info.mode & 0xffff };
		this.queue(() => this.zip.addEmptyDirectory(item.zipName, options));
		let children: string[];
		try {
			children = await readdir(fdPath(folder.handle));
		} catch (error) {
			// The size check counts an unreadable folder as empty; so does the zip.
			if (errorCode(error) !== "EACCES") throw error;
			children = [];
		}
		for (const child of children.sort()) {
			await this.walk(folder, {
				parent: folder.handle,
				name: child,
				zipName: `${item.zipName}/${child}`,
				rel: item.rel === "" ? child : `${item.rel}/${child}`,
			});
		}
	}

	/**
	 * Open the file from its folder's handle and check what was opened: an
	 * ordinary file, and not a hard-linked alias under a secret-looking name.
	 * Anything else, or a file gone since the walk, is left out.
	 */
	private async addFile(
		dir: FileHandle,
		item: ArchiveItem,
		size: number,
	): Promise<void> {
		if (this.output.destroyed) return;
		let handle: FileHandle;
		try {
			handle = await open(fdPath(dir, item.name), OPEN_FILE);
		} catch (error) {
			if (changedUnderUs(error)) return;
			throw error;
		}
		let info: Stats;
		try {
			info = await handle.stat();
		} catch (error) {
			await handle.close();
			throw error;
		}
		if (!info.isFile() || (info.nlink > 1 && isSecretPath(item.rel))) {
			await handle.close();
			return;
		}
		const file = handle.createReadStream({ start: 0 });
		// yazl does not watch its input, so a read error must end the download here.
		file.once("error", this.fail);
		this.reading.add(file);
		const closed = new Promise<void>((resolve) => file.once("close", resolve));
		this.zip.addReadStream(file, item.zipName, {
			mtime: info.mtime,
			mode: info.mode & 0xffff,
			size,
		});
		await closed;
		this.reading.delete(file);
	}
}

/**
 * Refuse a download over MAX_DOWNLOAD_BYTES before any zipping. The paths'
 * sizes add up; a directory counts the apparent size of its regular files,
 * walked from handles without following symlinks, and the walk stops as
 * soon as the cap is passed. A symlink named directly counts its target file.
 */
export async function checkDownloadSize(paths: readonly string[]): Promise<void> {
	const handles: FileHandle[] = [];
	try {
		const items: ArchiveItem[] = [];
		for (const path of paths) {
			const parent = await openDirectory(dirname(path));
			handles.push(parent);
			items.push({ parent, name: basename(path), zipName: path, rel: path });
		}
		await checkItemsSize(items);
	} finally {
		await Promise.all(handles.map((handle) => handle.close()));
	}
}

async function checkItemsSize(items: readonly ArchiveItem[]): Promise<void> {
	let total = 0;
	const count = (bytes: number) => {
		total += bytes;
		if (total > MAX_DOWNLOAD_BYTES) {
			throw new AgentFailure("FILE_TOO_LARGE", "that download is over the size limit");
		}
	};
	for (const item of items) await countEntry(item.parent, item.name, true, count);
}

/** Count a file's bytes, or walk a directory's children from its handle. */
async function countEntry(
	parent: FileHandle,
	name: string,
	named: boolean,
	count: (bytes: number) => void,
): Promise<void> {
	if (name === "") {
		await countChildren(parent, count);
		return;
	}
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(fdPath(parent, name));
		// A symlinked file downloads its target's bytes, so count those.
		if (named && info.isSymbolicLink()) {
			const target = await stat(fdPath(parent, name));
			if (target.isFile()) info = target;
		}
	} catch (error) {
		// A file removed mid-walk, or one zip could not read either, adds nothing.
		if (changedUnderUs(error) || errorCode(error) === "EACCES") return;
		throw error;
	}
	if (info.isFile()) {
		count(info.size);
		return;
	}
	if (!info.isDirectory()) return;
	let dir: FileHandle;
	try {
		dir = await openDirAt(parent, name);
	} catch (error) {
		if (changedUnderUs(error) || errorCode(error) === "EACCES") return;
		throw error;
	}
	try {
		await countChildren(dir, count);
	} finally {
		await dir.close();
	}
}

async function countChildren(
	dir: FileHandle,
	count: (bytes: number) => void,
): Promise<void> {
	let names: string[];
	try {
		names = await readdir(fdPath(dir));
	} catch (error) {
		if (errorCode(error) === "EACCES") return;
		throw error;
	}
	for (const child of names) await countEntry(dir, child, false, count);
}
