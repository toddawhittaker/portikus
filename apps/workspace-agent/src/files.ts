import { createHash, randomBytes } from "node:crypto";
import { type Dirent, constants as fsConstants, type Stats } from "node:fs";
import {
	type FileHandle,
	link,
	lstat,
	mkdir as mkdirFs,
	open,
	readdir,
	readlink,
	rename,
	unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
	isSecretPath,
	MAX_DOWNLOAD_BYTES,
	MAX_EDITOR_FILE_BYTES,
	MAX_TREE_ENTRIES,
	MAX_UPLOAD_BYTES,
	parseTreeAfter,
	type TreeEntry,
	type TreeResponse,
	treeAfter,
	type WriteFileResponse,
} from "@portikus/contracts";
import { type Located, locate, openLocatedFile, removeTree } from "./beneath.js";
import { readBounded } from "./bounded-read.js";
import { AgentFailure, errorCode, FileChanged } from "./errors.js";
import { isInside } from "./inside.js";
import { fdPath, type OpenProject, openDirAt, withProject } from "./project-dir.js";

/** How much of a file is sniffed for a NUL byte before it is called binary. */
const SNIFF_BYTES = 8 * 1024;

const TEXT_CONTENT_TYPE = "text/plain; charset=utf-8";
const BINARY_CONTENT_TYPE = "application/octet-stream";

export interface ResolvedPath {
	/** The target, with its parent directories already resolved. */
	path: string;
	exists: boolean;
}

function notFound(): AgentFailure {
	return new AgentFailure("FILE_NOT_FOUND", "no such file or directory");
}

function isDirectoryError(): AgentFailure {
	return new AgentFailure("BAD_REQUEST", "that path is a directory");
}

/**
 * Resolve a project-relative path to a path string, for callers that hand
 * a path on to another program. The walk is the same one every file route
 * makes on handles (SPEC.md §11.1, §24.6). An empty path means the project
 * directory itself. A final link must lead somewhere inside the project,
 * and the path still names the link.
 */
export async function resolveInProject(
	homeDir: string,
	slug: string,
	relPath: string,
	options: {
		mustExist: boolean;
		noLinks?: boolean;
	},
): Promise<ResolvedPath> {
	return withProject(homeDir, slug, async (project) => {
		// A file that may be absent can be below a folder that is gone too.
		const absentBelowMissing = !options.mustExist;
		const target = await locate(project, relPath, {
			follow: false,
			noLinks: options.noLinks,
			absentBelowMissing,
		});
		const path = join(await readlink(fdPath(project.dir)), target.rel);
		let exists = target.info !== null;
		if (target.info?.isSymbolicLink()) {
			const followed = await locate(project, relPath, {
				follow: true,
				absentBelowMissing,
			});
			exists = followed.info !== null;
		}
		if (!exists && options.mustExist) throw notFound();
		return { path, exists };
	});
}

function entryType(entry: {
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}) {
	if (entry.isSymbolicLink()) return "symlink" as const;
	if (entry.isDirectory()) return "dir" as const;
	if (entry.isFile()) return "file" as const;
	return "other" as const;
}

/** One collator for every listing; building one per sort call is slow. */
const NAME_ORDER = new Intl.Collator("en");

/**
 * List a directory: directories first, then everything else, alphabetical.
 * With noLinks, symlinks are left out of the listing.
 */
export async function listDir(
	homeDir: string,
	slug: string,
	relPath: string,
	after?: string,
	options: { noLinks?: boolean } = {},
): Promise<TreeResponse> {
	return withProject(homeDir, slug, (project) =>
		listDirAt(project, relPath, after, options),
	);
}

/** List a directory of an open project. */
export async function listDirAt(
	project: OpenProject,
	relPath: string,
	after?: string,
	options: { noLinks?: boolean } = {},
): Promise<TreeResponse> {
	const target = await locate(project, relPath, {
		follow: true,
		noLinks: options.noLinks,
	});
	if (!target.info) throw notFound();
	const dir = target.name === "" ? target.parent : await openListed(project, target);
	// withFileTypes gives the kind without a stat call, so a huge
	// directory is sorted and cut down before anything is stat'ed.
	const dirents: Dirent[] = await readdir(fdPath(dir), { withFileTypes: true });
	const order = (aDir: boolean, aName: string, bDir: boolean, bName: string) => {
		if (aDir !== bDir) return aDir ? -1 : 1;
		// Distinct names the collator ranks equal still need an order, or a
		// page token on one would skip the other.
		const ranked = NAME_ORDER.compare(aName, bName);
		if (ranked !== 0) return ranked;
		return aName < bName ? -1 : aName > bName ? 1 : 0;
	};
	dirents.sort((a, b) => order(a.isDirectory(), a.name, b.isDirectory(), b.name));
	let start = 0;
	if (after !== undefined) {
		const last = parseTreeAfter(after);
		start = dirents.findIndex(
			(dirent) => order(dirent.isDirectory(), dirent.name, last.isDir, last.name) > 0,
		);
		if (start === -1) start = dirents.length;
	}
	const page = dirents.slice(start, start + MAX_TREE_ENTRIES);
	const truncated = start + MAX_TREE_ENTRIES < dirents.length;
	const entries: TreeEntry[] = [];
	for (const dirent of page) {
		// lstat, so a symlink reports itself rather than what it points at.
		const info = await lstat(fdPath(dir, dirent.name)).catch(() => null);
		if (!info) continue;
		if (options.noLinks && info.isSymbolicLink()) continue;
		entries.push({
			name: dirent.name,
			type: entryType(info),
			size: info.size,
			mtimeMs: info.mtimeMs,
		});
	}
	const lastSent = page.at(-1);
	if (!truncated || !lastSent) return { entries, truncated };
	return { entries, truncated, next: treeAfter(lastSent.isDirectory(), lastSent.name) };
}

/** Open the located folder to list it; anything else is not a directory. */
async function openListed(project: OpenProject, target: Located): Promise<FileHandle> {
	try {
		return project.adopt(await openDirAt(target.parent, target.name));
	} catch (error) {
		if (errorCode(error) === "ENOENT") throw notFound();
		throw new AgentFailure("NOT_A_DIRECTORY", "not a directory");
	}
}

export interface ReadFileResult {
	/** Absent for a download: a large file is not hashed twice. */
	etag?: string;
	contentType: string;
	size: number;
	/** Present unless the file was requested as a download. */
	body?: Buffer;
	/** Present only for a download, so a large file is streamed. */
	stream?: Readable;
}

/**
 * Read an open file whole, from its start, within the editor's budget. The
 * type and size come from the handle itself, and a file that grows while it
 * is read stops one byte past the budget (SPEC.md §11.2, §24.2).
 */
async function readEditorBytes(handle: FileHandle): Promise<Buffer> {
	const read = await readBounded(handle, MAX_EDITOR_FILE_BYTES);
	if (read.status === "ok") return read.bytes;
	if (read.status === "directory") throw isDirectoryError();
	if (read.status === "not-regular") {
		throw new AgentFailure("BAD_REQUEST", "not a regular file");
	}
	throw new AgentFailure("FILE_TOO_LARGE", "that file is too large to open here");
}

/**
 * The etag of an open file, leaving it open. Every etag a conditional save
 * can carry came from a file within the editor's budget, so a larger file
 * can match none of them: it is not hashed, and reads as null.
 */
async function hashHandle(handle: FileHandle): Promise<string | null> {
	let bytes: Buffer;
	try {
		bytes = await readEditorBytes(handle);
	} catch (error) {
		if (error instanceof AgentFailure && error.code === "FILE_TOO_LARGE") return null;
		throw error;
	}
	return createHash("sha256").update(bytes).digest("hex");
}

function sniffContentType(sample: Buffer): string {
	return sample.includes(0) ? BINARY_CONTENT_TYPE : TEXT_CONTENT_TYPE;
}

/**
 * Read a file. An editor read is capped at MAX_EDITOR_FILE_BYTES; a download
 * streams instead, up to MAX_DOWNLOAD_BYTES (SPEC.md §11.2).
 */
export async function readFile(
	homeDir: string,
	slug: string,
	relPath: string,
	options: { download?: boolean; noLinks?: boolean } = {},
): Promise<ReadFileResult> {
	return withProject(homeDir, slug, (project) => readFileAt(project, relPath, options));
}

/** Read a file of an open project. */
export async function readFileAt(
	project: OpenProject,
	relPath: string,
	options: { download?: boolean; noLinks?: boolean } = {},
): Promise<ReadFileResult> {
	const { handle, info } = await openFileToRead(project, relPath, {
		noLinks: options.noLinks ?? false,
	});
	try {
		if (options.download) {
			if (info.size > MAX_DOWNLOAD_BYTES) {
				throw new AgentFailure(
					"FILE_TOO_LARGE",
					"that download is over the size limit",
				);
			}
			// One handle for the size and the bytes, so Content-Length cannot
			// disagree with what the stream then sends.
			const sample = Buffer.alloc(Math.min(SNIFF_BYTES, info.size));
			await handle.read(sample, 0, sample.length, 0);
			// The end stops a file that grows mid-download at the announced size.
			let stream: Readable;
			if (info.size === 0) {
				await handle.close();
				stream = Readable.from([]);
			} else {
				stream = handle.createReadStream({ start: 0, end: info.size - 1 });
			}
			return { contentType: sniffContentType(sample), size: info.size, stream };
		}
		const body = await readEditorBytes(handle);
		await handle.close();
		return {
			etag: createHash("sha256").update(body).digest("hex"),
			contentType: sniffContentType(body.subarray(0, SNIFF_BYTES)),
			size: body.length,
			body,
		};
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

/**
 * Open a project file to read, following links only inside the project. The
 * open handle is what is checked: an ordinary file, and, for a shared read
 * or a secret-looking path, a single link, so a hard link cannot show a
 * hidden file under another name (SPEC.md §24.6). The caller closes the
 * handle.
 */
async function openFileToRead(
	project: OpenProject,
	relPath: string,
	options: { noLinks: boolean },
): Promise<{ handle: FileHandle; info: Stats; rel: string }> {
	const target = await locate(project, relPath, {
		follow: true,
		noLinks: options.noLinks,
	});
	if (!target.info) throw notFound();
	if (target.name === "" || target.info.isDirectory()) throw isDirectoryError();
	// A FIFO or a device node would block the read forever, so only ordinary
	// files are served (SPEC.md §11.2).
	if (!target.info.isFile()) {
		throw new AgentFailure("BAD_REQUEST", "not a regular file");
	}
	const handle = await openLocatedFile(target);
	try {
		const info = await handle.stat();
		if (info.isDirectory()) throw isDirectoryError();
		if (!info.isFile()) throw new AgentFailure("BAD_REQUEST", "not a regular file");
		const guarded =
			options.noLinks || isSecretPath(relPath) || isSecretPath(target.rel);
		if (guarded && info.nlink > 1) throw notFound();
		return { handle, info, rel: target.rel };
	} catch (error) {
		await handle.close();
		throw error;
	}
}

export interface WriteOptions {
	/**
	 * The etag the caller last saw; the write fails if the file moved on.
	 * "*" is the HTTP wildcard: any existing file will do, which is what a
	 * deliberate replace asks for (RFC 9110, SPEC.md §11.2).
	 */
	ifMatch?: string;
	/** The file must not exist yet. */
	ifNoneMatch?: boolean;
	/** An upload: streamed to disk and allowed up to MAX_UPLOAD_BYTES. */
	upload?: boolean;
}

/** The hash of the file `name` in `parent`, opened without following a link. */
async function hashAt(parent: FileHandle, name: string): Promise<string | null> {
	const handle = await openLocatedFile({ parent, name, rel: name, info: null });
	try {
		return await hashHandle(handle);
	} finally {
		await handle.close();
	}
}

/**
 * Refuse a write whose condition does not hold. Returns the existing file's
 * mode for a replace, so the new file keeps it.
 */
async function checkWriteCondition(
	target: Located,
	options: WriteOptions,
): Promise<number | undefined> {
	if (options.ifNoneMatch) {
		if (target.info) throw new AgentFailure("FILE_EXISTS", "that file already exists");
		return undefined;
	}
	if (!target.info) throw new AgentFailure("FILE_NOT_FOUND", "no such file");
	if (target.name === "" || target.info.isDirectory()) throw isDirectoryError();
	const handle = await openLocatedFile(target);
	try {
		const info = await handle.stat();
		if (info.isDirectory()) throw isDirectoryError();
		if (!info.isFile()) throw new AgentFailure("BAD_REQUEST", "not a regular file");
		if (options.ifMatch !== "*") {
			const current = await hashHandle(handle);
			if (current !== options.ifMatch) throw new FileChanged(current);
		}
		return info.mode & 0o7777;
	} finally {
		await handle.close();
	}
}

/**
 * Write a file with a conditional guard, so a stale browser cannot overwrite
 * a newer version on disk (SPEC.md §13.5).
 *
 * The body streams into a temporary file in the same directory and is moved
 * over the target only once it has arrived whole. A failed save - over the
 * cap, a dropped connection, a stream error - must never lose the student's
 * file, so the target is never truncated before the body is known good
 * (SPEC.md §13.5). Every step goes through the handle of the target's
 * folder, and the temporary file is opened with O_EXCL and O_NOFOLLOW, so
 * no link and no swapped folder can redirect the write (SPEC.md §24.6).
 */
export async function writeFile(
	homeDir: string,
	slug: string,
	relPath: string,
	body: Readable,
	options: WriteOptions,
): Promise<WriteFileResponse> {
	const conditions = (options.ifMatch ? 1 : 0) + (options.ifNoneMatch ? 1 : 0);
	if (conditions !== 1) {
		throw new AgentFailure(
			"BAD_REQUEST",
			"a write needs exactly one of If-Match or If-None-Match",
		);
	}
	return withProject(homeDir, slug, (project) =>
		writeFileAt(project, relPath, body, options),
	);
}

/** Write a file of an open project under its condition. */
export async function writeFileAt(
	project: OpenProject,
	relPath: string,
	body: Readable,
	options: WriteOptions,
): Promise<WriteFileResponse> {
	const target = await locateForWrite(project, relPath);
	const mode = await checkWriteCondition(target, options);

	const limit = options.upload ? MAX_UPLOAD_BYTES : MAX_EDITOR_FILE_BYTES;
	const hash = createHash("sha256");
	const temporary = tempName(target.name);
	const handle = await open(
		fdPath(target.parent, temporary),
		fsConstants.O_WRONLY |
			fsConstants.O_CREAT |
			fsConstants.O_EXCL |
			fsConstants.O_NOFOLLOW,
		0o644,
	);
	let closed = false;
	try {
		if (mode !== undefined) {
			// Keep executable bits and the like across the rename.
			await handle.chmod(mode);
		}
		const size = await copyBody(body, handle, limit, hash);
		await handle.close();
		closed = true;
		await moveIntoPlace(target.parent, temporary, target.name, options);
		return { etag: hash.digest("hex"), size };
	} catch (error) {
		if (!closed) {
			await handle.close().catch(() => {});
		}
		// Nothing touched the target, so leaving the temp file behind is the
		// only damage a failure can do; remove it.
		await unlink(fdPath(target.parent, temporary)).catch(() => {});
		throw error;
	}
}

/** The target of a write or a new folder: never a link, even a dangling one. */
async function locateForWrite(project: OpenProject, relPath: string): Promise<Located> {
	const target = await locate(project, relPath, { follow: false });
	if (target.info?.isSymbolicLink()) {
		throw new AgentFailure("PATH_INVALID", "that name is a symbolic link");
	}
	return target;
}

/** Stream the body into the open temporary file, refusing one over `limit`; returns its size. */
async function copyBody(
	body: Readable,
	handle: FileHandle,
	limit: number,
	hash: ReturnType<typeof createHash>,
): Promise<number> {
	let size = 0;
	// destroyOnReturn: false, so stopping at the cap leaves the request
	// stream alive and the route can still answer on it (SPEC.md §13.5).
	let overLimit = false;
	for await (const chunk of body.iterator({ destroyOnReturn: false })) {
		const buffer = chunk as Buffer;
		if (size + buffer.length > limit) {
			overLimit = true;
			break;
		}
		size += buffer.length;
		hash.update(buffer);
		await writeAll(handle, buffer);
	}
	if (overLimit) {
		// Stop pulling bytes; the caller decides when to close the socket.
		body.pause();
		throw new AgentFailure("FILE_TOO_LARGE", "that file is too large");
	}
	return size;
}

/**
 * Write the whole buffer. A write may take fewer bytes than it was given when
 * the disk or quota fills (SPEC.md §13.5), so keep going with the rest; one
 * that takes none is a full disk, and the caller must not keep the file.
 */
async function writeAll(handle: FileHandle, buffer: Buffer): Promise<void> {
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesWritten } = await handle.write(
			buffer,
			offset,
			buffer.length - offset,
			null,
		);
		if (bytesWritten <= 0) {
			throw new AgentFailure("STORAGE_FULL", "no space left in the home folder");
		}
		offset += bytesWritten;
	}
}

/** Put the finished temporary file in place, under the write's condition. */
async function moveIntoPlace(
	parent: FileHandle,
	temporary: string,
	name: string,
	options: WriteOptions,
): Promise<void> {
	if (options.ifNoneMatch) {
		// link fails with EEXIST rather than replacing anything, so a file
		// that appeared while the body was in flight survives. It also
		// fails on a dangling symlink instead of following it
		// (SPEC.md §13.5, §24.6).
		try {
			await link(fdPath(parent, temporary), fdPath(parent, name));
		} catch (error) {
			if (errorCode(error) === "EEXIST") {
				throw new AgentFailure("FILE_EXISTS", "that file already exists");
			}
			throw error;
		}
		await unlink(fdPath(parent, temporary));
		return;
	}
	// The folder's identity, not its path, names the target, so two routes
	// to one folder still share a lock.
	const folder = await parent.stat({ bigint: true });
	await replaceInTurn(`${folder.dev}:${folder.ino}/${name}`, async () => {
		// "*" is the HTTP wildcard: any existing version will do.
		if (options.ifMatch !== "*") {
			// Re-check just before the rename so a write that landed while the
			// body was in flight is not lost (SPEC.md §13.5).
			const current = await hashAt(parent, name);
			if (current !== options.ifMatch) {
				throw new FileChanged(current);
			}
		}
		await rename(fdPath(parent, temporary), fdPath(parent, name));
	});
}

/** The last replace queued for each target; see replaceInTurn. */
const replaceQueue = new Map<string, Promise<void>>();

/**
 * Run the final compare-and-replace of a save after every earlier one for the
 * same target, so two saves from one revision cannot both pass the check
 * before either renames (SPEC.md §13.5). Only this step waits; bodies still
 * stream in parallel.
 */
async function replaceInTurn(key: string, replace: () => Promise<void>): Promise<void> {
	const turn = (replaceQueue.get(key) ?? Promise.resolve()).then(replace);
	const settled = turn.then(
		() => {},
		() => {},
	);
	replaceQueue.set(key, settled);
	try {
		await turn;
	} finally {
		if (replaceQueue.get(key) === settled) replaceQueue.delete(key);
	}
}

/**
 * The temporary file's name. The random suffix adds 22 bytes, so the basename
 * is cut to 200 bytes first and a long name cannot overflow NAME_MAX.
 */
function tempName(base: string): string {
	let short = base;
	while (Buffer.byteLength(short) > 200) {
		short = short.slice(0, -1);
	}
	return `.${short}.portikus-${randomBytes(6).toString("hex")}`;
}

/** Create a directory. Its parent must already exist (SPEC.md §11.2). */
export async function mkdir(
	homeDir: string,
	slug: string,
	relPath: string,
): Promise<void> {
	await withProject(homeDir, slug, async (project) => {
		const target = await locateForWrite(project, relPath);
		if (target.info) {
			throw new AgentFailure("FILE_EXISTS", "that name is already taken");
		}
		try {
			await mkdirFs(fdPath(target.parent, target.name));
		} catch (error) {
			// Something else may have taken the name since the check above.
			if (errorCode(error) === "EEXIST") {
				throw new AgentFailure("FILE_EXISTS", "that name is already taken");
			}
			throw error;
		}
	});
}

function takenError(): AgentFailure {
	return new AgentFailure("FILE_EXISTS", "that name is already taken");
}

/** Move or rename inside one project; both ends are confined to it. */
export async function move(
	homeDir: string,
	slug: string,
	from: string,
	to: string,
	replace = false,
): Promise<void> {
	await withProject(homeDir, slug, async (project) => {
		const source = await locate(project, from, { follow: false });
		if (!source.info) throw notFound();
		const target = await locateForWrite(project, to);
		const same = source.rel === target.rel;
		if (source.name === "" || (!same && isInside(`/${source.rel}`, `/${target.rel}`))) {
			throw new AgentFailure("BAD_REQUEST", "a directory cannot be moved into itself");
		}
		// Two moves to one name share the save lock, and each checks the name
		// inside it, so the second finds the first's file (SPEC.md §11.2).
		const folder = await target.parent.stat({ bigint: true });
		await replaceInTurn(`${folder.dev}:${folder.ino}/${target.name}`, async () => {
			const taken =
				target.name === ""
					? target.info
					: await lstatOrNull(target.parent, target.name);
			if (taken) {
				// A folder in the way gets its own code, so the student is never
				// offered a replace that cannot happen (SPEC.md §11.2).
				if (!same && (target.name === "" || taken.isDirectory())) {
					throw new AgentFailure("DIRECTORY_EXISTS", "a folder has that name");
				}
				// Only a file may replace a file; a directory is never overwritten.
				if (!replace || same || !source.info?.isFile() || !taken.isFile()) {
					throw takenError();
				}
			}
			try {
				// rename acts on a final symlink itself, so a link is moved, not
				// followed. Another process could still take the name after the
				// check above; Node has no RENAME_NOREPLACE, so that race is left
				// open and reported as a conflict when the kernel notices it.
				await rename(
					fdPath(source.parent, source.name),
					fdPath(target.parent, target.name),
				);
			} catch (error) {
				const code = errorCode(error);
				if (code === "EEXIST" || code === "ENOTEMPTY") throw takenError();
				if (code === "EINVAL") {
					throw new AgentFailure(
						"BAD_REQUEST",
						"a directory cannot be moved into itself",
					);
				}
				throw error;
			}
		});
	});
}

/** The entry's own metadata, never following a final symlink; null when absent. */
async function lstatOrNull(parent: FileHandle, name: string): Promise<Stats | null> {
	try {
		return await lstat(fdPath(parent, name));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return null;
		throw error;
	}
}

/** Delete a file or directory. A final symlink is removed, never followed. */
export async function remove(
	homeDir: string,
	slug: string,
	relPath: string,
): Promise<void> {
	if (relPath === "") {
		throw new AgentFailure("PATH_INVALID", "the project itself cannot be deleted here");
	}
	await withProject(homeDir, slug, async (project) => {
		const target = await locate(project, relPath, { follow: false });
		if (!target.info) throw notFound();
		if (target.name === "") {
			throw new AgentFailure(
				"PATH_INVALID",
				"the project itself cannot be deleted here",
			);
		}
		// A folder is emptied from its own handle; anything else, a link
		// included, is unlinked by name and never followed (SPEC.md §24.6).
		if (target.info.isDirectory()) await removeTree(target.parent, target.name);
		else await unlink(fdPath(target.parent, target.name));
	});
}
