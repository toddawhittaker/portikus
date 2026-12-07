/**
 * "Extract here" for a zip in the Files pane. The central directory is read
 * and checked before anything is written: every entry must stay inside the
 * new folder (SPEC.md §11.1, §24.6), no entry may be a symbolic link or
 * touch `.git`, and the entry count and declared size are capped so a zip
 * bomb is refused up front. The agent then inflates each entry itself into
 * a fresh staging folder, counting bytes and created entries as it goes,
 * since headers can lie. Every folder and file is created from the handle
 * of the folder above it, never through a link, and the staging folder is
 * renamed into place through the handle of the zip's folder. On any
 * failure nothing is left behind.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	mkdir,
	open,
	readdir,
	rename,
	rmdir,
	statfs,
} from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw } from "node:zlib";
import {
	type ExtractProgress,
	MAX_EXTRACT_BYTES,
	MAX_EXTRACT_ENTRIES,
} from "@portikus/contracts";
import { type Located, locate, removeTree } from "./beneath.js";
import { AgentFailure, errorCode, isNoSpace } from "./errors.js";
import { safeArchiveName } from "./inside.js";
import { fdPath, type OpenProject, openDirAt, withProject } from "./project-dir.js";

export interface ZipEntry {
	/** The stored name, with backslashes read as separators. */
	name: string;
	size: number;
	isDir: boolean;
	isSymlink: boolean;
	encrypted: boolean;
	/** 0 stored, 8 deflated; anything else is refused. */
	method: number;
	compressedSize: number;
	crc: number;
	/** Where the entry's local header starts. */
	localOffset: number;
	/** The permission bits a Unix zip recorded, or 0. */
	mode: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_BYTES = 22;
const LOCAL_HEADER_BYTES = 30;
const MAX_COMMENT_BYTES = 0xffff;
/** Far more than 10,000 entries need; refuses a lying directory size. */
const MAX_CENTRAL_BYTES = 64 * 1024 * 1024;
const UNICODE_PATH_EXTRA = 0x7075;
/** Names flagged UTF-8 by general-purpose bit 11. */
const UTF8_FLAG = 0x800;
const STORED = 0;
const DEFLATED = 8;
/** A Windows drive letter such as `C:`; refused in zip entry names only. */
const DRIVE_PREFIX = /^[A-Za-z]:/;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const UNIX_HOST = 3;
/** The prefix of an extraction's staging folder, beside where it will land. */
const STAGING_PREFIX = ".portikus-extract-";

/** Each running extraction's progress, by project slug (SPEC.md §11.2). */
const progress = new Map<string, ExtractProgress>();

/** How far the project's running extraction has got; total 0 when none runs. */
export function extractProgress(slug: string): ExtractProgress {
	return { ...(progress.get(slug) ?? { done: 0, total: 0 }) };
}

function invalid(message: string): AgentFailure {
	return new AgentFailure("ARCHIVE_INVALID", message);
}

function damaged(): AgentFailure {
	return invalid("the zip is damaged");
}

/**
 * True when an extra-field block holds a Unicode path (0x7075) that names
 * something other than the header name, which unzip would use instead.
 */
function unicodePathDiffers(extra: Buffer, headerName: Buffer): boolean {
	let at = 0;
	while (at + 4 <= extra.length) {
		const tag = extra.readUInt16LE(at);
		const size = extra.readUInt16LE(at + 2);
		const body = extra.subarray(at + 4, at + 4 + size);
		// Version (1 byte) and a CRC of the header name (4) come first.
		if (tag === UNICODE_PATH_EXTRA && !body.subarray(5).equals(headerName)) return true;
		at += 4 + size;
	}
	return false;
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** An entry name: UTF-8 when flagged or when it decodes as UTF-8, else Latin-1. */
function decodeName(bytes: Buffer, flags: number): string {
	if (flags & UTF8_FLAG) return bytes.toString("utf8");
	try {
		return STRICT_UTF8.decode(bytes);
	} catch {
		return bytes.toString("latin1");
	}
}

/**
 * Read the zip's central directory from an open handle. Zip64 archives
 * are refused: their sizes would not fit the caps anyway, and the plain
 * format is all a starter zip needs.
 */
export async function readZipEntries(handle: FileHandle): Promise<ZipEntry[]> {
	try {
		const { size } = await handle.stat();
		const tailBytes = Math.min(size, EOCD_BYTES + MAX_COMMENT_BYTES);
		const tail = Buffer.alloc(tailBytes);
		await handle.read(tail, 0, tailBytes, size - tailBytes);
		const eocd = findEndOfCentralDirectory(tail);
		if (eocd < 0) throw invalid("not a zip file");
		const count = tail.readUInt16LE(eocd + 10);
		const centralSize = tail.readUInt32LE(eocd + 12);
		const centralOffset = tail.readUInt32LE(eocd + 16);
		if (
			count === 0xffff ||
			centralSize === 0xffffffff ||
			centralOffset === 0xffffffff
		) {
			throw invalid("zip64 archives are not supported");
		}
		if (count > MAX_EXTRACT_ENTRIES) {
			throw new AgentFailure("FILE_TOO_LARGE", "the zip holds too many entries");
		}
		if (centralSize > MAX_CENTRAL_BYTES || centralOffset + centralSize > size) {
			throw damaged();
		}
		const central = Buffer.alloc(centralSize);
		await handle.read(central, 0, centralSize, centralOffset);

		const entries: ZipEntry[] = [];
		let at = 0;
		for (let index = 0; index < count; index++) {
			const read = readCentralEntry(central, at);
			if (read.entry.localOffset >= centralOffset) throw damaged();
			entries.push(read.entry);
			at = read.next;
		}
		// Bytes left over could hide entries another tool would read.
		if (at !== centralSize || centralOffset + centralSize !== size - tailBytes + eocd) {
			throw damaged();
		}
		return entries;
	} catch (error) {
		if (error instanceof AgentFailure) throw error;
		throw invalid("the zip could not be read");
	}
}

/** Where the end-of-central-directory record starts in `tail`, or -1. */
function findEndOfCentralDirectory(tail: Buffer): number {
	for (let at = tail.length - EOCD_BYTES; at >= 0; at--) {
		if (tail.readUInt32LE(at) === EOCD_SIGNATURE) return at;
	}
	return -1;
}

/** The central-directory entry at `at`, and where the next one starts. */
function readCentralEntry(
	central: Buffer,
	at: number,
): { entry: ZipEntry; next: number } {
	if (at + 46 > central.length || central.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
		throw damaged();
	}
	const host = central.readUInt8(at + 5);
	const flags = central.readUInt16LE(at + 8);
	const method = central.readUInt16LE(at + 10);
	const crc = central.readUInt32LE(at + 16);
	const compressedSize = central.readUInt32LE(at + 20);
	const entrySize = central.readUInt32LE(at + 24);
	const nameLength = central.readUInt16LE(at + 28);
	const extraLength = central.readUInt16LE(at + 30);
	const commentLength = central.readUInt16LE(at + 32);
	const external = central.readUInt32LE(at + 38);
	const localOffset = central.readUInt32LE(at + 42);
	const end = at + 46 + nameLength;
	if (end + extraLength > central.length) throw damaged();
	const rawName = central.subarray(at + 46, end);
	const extra = central.subarray(end, end + extraLength);
	if (unicodePathDiffers(extra, rawName)) {
		throw invalid("the zip holds a second, different name for an entry");
	}
	const name = decodeName(rawName, flags).replaceAll("\\", "/");
	if (entrySize === 0xffffffff || compressedSize === 0xffffffff) {
		throw invalid("zip64 archives are not supported");
	}
	const unixMode = (external >>> 16) & 0xffff;
	return {
		entry: {
			name,
			size: entrySize,
			isDir: name.endsWith("/"),
			// unzip makes links for several made-by hosts, so the host is ignored.
			isSymlink: (unixMode & S_IFMT) === S_IFLNK,
			encrypted: (flags & 1) === 1,
			method,
			compressedSize,
			crc,
			localOffset,
			mode: host === UNIX_HOST ? unixMode & 0o777 : 0,
		},
		next: end + extraLength + commentLength,
	};
}

/**
 * Refuse the whole zip unless every entry is safe and it fits the caps.
 * Starter zips need no links, so every symbolic link is refused, and so is
 * any `.git` path part (Git's own rule), which could plant a hook or config.
 */
export function checkEntries(entries: readonly ZipEntry[]): void {
	if (entries.length > MAX_EXTRACT_ENTRIES) {
		throw new AgentFailure("FILE_TOO_LARGE", "the zip holds too many entries");
	}
	let total = 0;
	for (const entry of entries) {
		// A zip may come from Windows, where a drive prefix names another root.
		if (!safeArchiveName(entry.name) || DRIVE_PREFIX.test(entry.name)) {
			throw invalid("the zip holds an unsafe path");
		}
		if (entry.encrypted) throw invalid("the zip is password-protected");
		if (entry.isSymlink) throw invalid("the zip holds a symbolic link");
		if (entry.name.split("/").some((part) => part.toLowerCase() === ".git")) {
			throw invalid("the zip writes into a .git folder");
		}
		if (!entry.isDir && entry.method !== STORED && entry.method !== DEFLATED) {
			throw invalid("the zip uses a compression method that is not supported");
		}
		total += entry.size;
	}
	if (total > MAX_EXTRACT_BYTES) {
		throw tooLarge();
	}
}

/** The folder name for a zip: its name without `.zip`, never `.git`. */
export function folderNameFor(zipName: string): string {
	const stem = zipName.replace(/\.zip$/i, "");
	if (stem === "") return "archive";
	return stem.toLowerCase() === ".git" ? "git-archive" : stem;
}

function tooLarge(): AgentFailure {
	return new AgentFailure("FILE_TOO_LARGE", "the zip unpacks to more than the cap");
}

function tooManyEntries(): AgentFailure {
	return new AgentFailure("FILE_TOO_LARGE", "the zip holds too many entries");
}

/**
 * Refuse any symbolic link or `.git` part at all in the open extracted
 * folder. Nothing the agent writes is a link, so this only catches one
 * planted in the staging folder while it filled.
 */
export async function checkExtracted(dir: FileHandle): Promise<void> {
	for (const dirent of await readdir(fdPath(dir), { withFileTypes: true })) {
		if (dirent.isSymbolicLink()) throw invalid("the zip holds a symbolic link");
		if (dirent.name.toLowerCase() === ".git") {
			throw invalid("the zip writes into a .git folder");
		}
		if (!dirent.isDirectory()) continue;
		let child: FileHandle;
		try {
			child = await openDirAt(dir, dirent.name);
		} catch {
			// Swapped for a link since the listing.
			throw invalid("the zip could not be extracted");
		}
		try {
			await checkExtracted(child);
		} finally {
			await child.close();
		}
	}
}

/** What one extraction has used so far, checked as each entry is written. */
interface Budget {
	bytes: number;
	entries: number;
}

function countEntry(budget: Budget): void {
	budget.entries += 1;
	if (budget.entries > MAX_EXTRACT_ENTRIES) throw tooManyEntries();
}

/**
 * The folder `parts` below the staging folder, made where missing; each
 * made folder counts as an entry. The caller closes the returned handle
 * unless it is `staging` itself.
 */
async function folderFor(
	staging: FileHandle,
	parts: readonly string[],
	budget: Budget,
): Promise<FileHandle> {
	let current = staging;
	for (const part of parts) {
		let next: FileHandle;
		try {
			try {
				await mkdir(fdPath(current, part), 0o755);
				countEntry(budget);
			} catch (error) {
				if (errorCode(error) !== "EEXIST") throw error;
			}
			try {
				next = await openDirAt(current, part);
			} catch {
				// A file of that name, or a link planted in the staging folder.
				throw invalid("the zip could not be extracted");
			}
		} finally {
			if (current !== staging) await current.close();
		}
		current = next;
	}
	return current;
}

/** The entry's compressed bytes, read from the open zip after its local header. */
async function entryData(zip: FileHandle, entry: ZipEntry): Promise<Readable> {
	const header = Buffer.alloc(LOCAL_HEADER_BYTES);
	const { bytesRead } = await zip.read(
		header,
		0,
		LOCAL_HEADER_BYTES,
		entry.localOffset,
	);
	if (bytesRead !== LOCAL_HEADER_BYTES || header.readUInt32LE(0) !== LOCAL_SIGNATURE) {
		throw damaged();
	}
	const start =
		entry.localOffset +
		LOCAL_HEADER_BYTES +
		header.readUInt16LE(26) +
		header.readUInt16LE(28);
	if (entry.compressedSize === 0) return Readable.from([]);
	return zip.createReadStream({
		start,
		end: start + entry.compressedSize - 1,
		autoClose: false,
	});
}

/**
 * Inflate one file entry into `name` inside `dir`. The bytes are counted
 * as they arrive: past the entry's declared size or the zip's total cap
 * the extraction stops. A later entry of a name already written is skipped,
 * as `unzip -n` would.
 */
async function writeFileEntry(
	zip: FileHandle,
	entry: ZipEntry,
	dir: FileHandle,
	name: string,
	budget: Budget,
	signal?: AbortSignal,
): Promise<void> {
	let out: FileHandle;
	try {
		out = await open(
			fdPath(dir, name),
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			entry.mode || 0o644,
		);
	} catch (error) {
		if (errorCode(error) === "EEXIST") return;
		throw error;
	}
	try {
		countEntry(budget);
		let written = 0;
		let sum = 0;
		const sink = async (chunks: AsyncIterable<Buffer>) => {
			for await (const chunk of chunks) {
				if (signal?.aborted) throw aborted();
				written += chunk.length;
				budget.bytes += chunk.length;
				if (written > entry.size || budget.bytes > MAX_EXTRACT_BYTES) throw tooLarge();
				sum = crc32(chunk, sum);
				await out.write(chunk);
			}
		};
		const source = await entryData(zip, entry);
		if (entry.method === DEFLATED) await pipeline(source, createInflateRaw(), sink);
		else await pipeline(source, sink);
		if (written !== entry.size || sum !== entry.crc) throw damaged();
	} catch (error) {
		if (error instanceof AgentFailure || isNoSpace(error)) throw error;
		throw invalid("the zip could not be extracted");
	} finally {
		await out.close();
	}
}

function aborted(): AgentFailure {
	return new AgentFailure("INTERNAL", "the request was aborted");
}

/** Write every entry of the checked zip into the staging folder. */
async function writeEntries(
	zip: FileHandle,
	entries: readonly ZipEntry[],
	staging: FileHandle,
	state: ExtractProgress,
	signal?: AbortSignal,
): Promise<void> {
	const budget: Budget = { bytes: 0, entries: 0 };
	for (const entry of entries) {
		if (signal?.aborted) throw aborted();
		const parts = entry.name.split("/").filter((part) => part !== "" && part !== ".");
		const folders = entry.isDir ? parts : parts.slice(0, -1);
		const dir = await folderFor(staging, folders, budget);
		try {
			const name = parts.at(-1);
			if (!entry.isDir && name !== undefined) {
				await writeFileEntry(zip, entry, dir, name, budget, signal);
			}
		} finally {
			if (dir !== staging) await dir.close();
		}
		// A header can claim fewer entries than are written, so the count stops at the total.
		state.done = Math.min(state.done + 1, state.total);
	}
}

/**
 * Claim a new folder next to the zip. A taken name gets `-2`, `-3` and so
 * on, so an extraction never merges into a folder that already exists.
 */
async function claimFolder(parent: FileHandle, stem: string): Promise<string> {
	for (let n = 1; n <= 100; n++) {
		const name = n === 1 ? stem : `${stem}-${n}`;
		try {
			await mkdir(fdPath(parent, name));
			return name;
		} catch (error) {
			if (errorCode(error) === "EEXIST") continue;
			throw error;
		}
	}
	throw new AgentFailure("FILE_EXISTS", "every folder name for this zip is taken");
}

async function freeBytes(dir: FileHandle): Promise<number> {
	const space = await statfs(fdPath(dir));
	return space.bavail * space.bsize;
}

/**
 * Extract a project's zip into a new folder beside it and return that
 * folder's project-relative path. Aborting `signal` stops the extraction.
 */
export async function extractZip(
	homeDir: string,
	slug: string,
	relPath: string,
	signal?: AbortSignal,
): Promise<string> {
	return withProject(homeDir, slug, (project) =>
		extractInProject(project, relPath, signal),
	);
}

async function extractInProject(
	project: OpenProject,
	relPath: string,
	signal?: AbortSignal,
): Promise<string> {
	const target = await locate(project, relPath, { follow: false });
	if (!target.info)
		throw new AgentFailure("FILE_NOT_FOUND", "no such file or directory");
	if (target.info.isSymbolicLink()) {
		throw new AgentFailure("PATH_INVALID", "that name is a symbolic link");
	}
	if (target.name === "" || !/\.zip$/i.test(target.name)) {
		throw invalid("only .zip files can be extracted");
	}
	// One handle for the checks and for the bytes extracted. O_NONBLOCK
	// keeps a FIFO named .zip from hanging the open.
	let zip: FileHandle;
	try {
		zip = await open(
			fdPath(target.parent, target.name),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		if (errorCode(error) === "ELOOP") {
			throw new AgentFailure("PATH_INVALID", "that name is a symbolic link");
		}
		throw error;
	}
	try {
		if (!(await zip.stat()).isFile()) throw invalid("only .zip files can be extracted");
		const entries = await readZipEntries(zip);
		checkEntries(entries);
		const declared = entries.reduce((sum, entry) => sum + entry.size, 0);
		if ((await freeBytes(target.parent)) < declared) {
			throw new AgentFailure("STORAGE_FULL", "no space left in the home folder");
		}
		const state = { done: 0, total: entries.length };
		progress.set(project.slug, state);
		const name = await stageAndPlace(target, (staging) =>
			writeEntries(zip, entries, staging, state, signal),
		);
		const folder = target.rel.split("/").slice(0, -1);
		return [...folder, name].join("/");
	} catch (error) {
		if (isNoSpace(error)) {
			throw new AgentFailure("STORAGE_FULL", "no space left in the home folder");
		}
		throw error;
	} finally {
		progress.delete(project.slug);
		await zip.close();
	}
}

/**
 * Fill a fresh staging folder beside the zip, then rename it over a newly
 * claimed empty folder, all through the handle of the zip's folder. A
 * failure at any step removes both, so nothing is left behind.
 */
async function stageAndPlace(
	target: Located,
	fill: (staging: FileHandle) => Promise<void>,
): Promise<string> {
	const parent = target.parent;
	const stagingName = `${STAGING_PREFIX}${randomBytes(8).toString("hex")}`;
	await mkdir(fdPath(parent, stagingName));
	let claimed: string | null = null;
	try {
		const staging = await openDirAt(parent, stagingName);
		try {
			await fill(staging);
			await checkExtracted(staging);
		} finally {
			await staging.close();
		}
		claimed = await claimFolder(parent, folderNameFor(target.name));
		// rename over the empty claimed folder; one filled meanwhile refuses it.
		await rename(fdPath(parent, stagingName), fdPath(parent, claimed));
		return claimed;
	} catch (error) {
		await removeTree(parent, stagingName).catch(() => {});
		if (claimed) await rmdir(fdPath(parent, claimed)).catch(() => {});
		if (errorCode(error) === "ENOTEMPTY" || errorCode(error) === "EEXIST") {
			throw new AgentFailure("FILE_EXISTS", "that folder name was taken meanwhile");
		}
		throw error;
	}
}
