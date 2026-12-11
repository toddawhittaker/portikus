/**
 * Read a project file within a byte budget (SPEC.md §24.2). The project is the
 * student's, so its files may be named pipes, devices, or files still being
 * written; none of these may block a filesystem worker or exhaust memory.
 */
import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { errorCode } from "./errors.js";

const CHUNK_BYTES = 64 * 1024;

export type BoundedRead =
	| { status: "ok"; bytes: Buffer }
	| { status: "directory" }
	| { status: "not-regular" }
	| { status: "too-large" };

export interface BoundedReadOptions {
	/** Refuse a path whose last part is a symbolic link, as "not-regular". */
	noFollow?: boolean;
}

/**
 * Read a whole regular file of at most `limit` bytes, from a path or from an
 * already-open handle (read from its start and left open). A missing path
 * throws the usual ENOENT.
 */
export async function readBounded(
	source: string | FileHandle,
	limit: number,
	options: BoundedReadOptions = {},
): Promise<BoundedRead> {
	if (typeof source !== "string") return readHandle(source, limit);
	let handle: FileHandle;
	try {
		// O_NONBLOCK keeps a named pipe from holding the open until a writer
		// appears; a regular file ignores it.
		const flags = constants.O_RDONLY | constants.O_NONBLOCK;
		handle = await open(
			source,
			options.noFollow ? flags | constants.O_NOFOLLOW : flags,
		);
	} catch (error) {
		const code = errorCode(error);
		// A socket cannot be opened at all.
		if (code === "ENXIO") return { status: "not-regular" };
		if (code === "ELOOP" && options.noFollow) return { status: "not-regular" };
		throw error;
	}
	try {
		return await readHandle(handle, limit);
	} finally {
		await handle.close();
	}
}

async function readHandle(handle: FileHandle, limit: number): Promise<BoundedRead> {
	const info = await handle.stat();
	if (info.isDirectory()) return { status: "directory" };
	if (!info.isFile()) return { status: "not-regular" };
	if (info.size > limit) return { status: "too-large" };
	// The size can change after the stat, so read until EOF but never more
	// than one byte past the limit: that byte proves the file is too large.
	const chunks: Buffer[] = [];
	let total = 0;
	while (total <= limit) {
		const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, limit + 1 - total));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
		if (bytesRead === 0) break;
		chunks.push(buffer.subarray(0, bytesRead));
		total += bytesRead;
	}
	if (total > limit) return { status: "too-large" };
	return { status: "ok", bytes: Buffer.concat(chunks, total) };
}
