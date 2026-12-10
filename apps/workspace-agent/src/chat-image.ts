/**
 * Read one local image for an assistant reply (SPEC.md §24.1). The path is
 * project-relative or absolute; either way it is walked from held handles
 * and must stay inside the student's home folder, so a symlink, or a folder
 * swapped for one mid-read, cannot reach anything else. Only
 * png, jpeg, gif and webp up to the chat image cap are served, and the
 * bytes must agree with the extension, so a renamed SVG or HTML file is
 * refused.
 */
import { type FileHandle, readlink } from "node:fs/promises";
import {
	ChatImagePath,
	chatImageType,
	MAX_CHAT_IMAGE_BYTES,
} from "@portikus/contracts";
import { locateFrom, openLocatedFile } from "./beneath.js";
import { AgentFailure } from "./errors.js";
import { relativeInside } from "./inside.js";
import { fdPath, type OpenProject, openDirectory, withProject } from "./project-dir.js";

/** The type the first bytes of a file show it to be, or null for anything else. */
export function sniffImageType(head: Uint8Array): string | null {
	const starts = (bytes: number[], at = 0) =>
		bytes.every((byte, index) => head[at + index] === byte);
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
	if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
	// "RIFF", four length bytes, then "WEBP".
	if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) {
		return "image/webp";
	}
	return null;
}

export interface ChatImage {
	contentType: string;
	body: Buffer;
}

export async function readChatImage(
	homeDir: string,
	slug: string,
	path: string,
): Promise<ChatImage> {
	if (!ChatImagePath.safeParse(path).success) {
		throw new AgentFailure("PATH_INVALID", "invalid path");
	}
	const declared = chatImageType(path);
	if (declared === null) {
		throw new AgentFailure("BAD_REQUEST", "not an image chat can show");
	}
	return withProject(homeDir, slug, async (project) => {
		const handle = await openInHome(homeDir, project, path);
		try {
			const info = await handle.stat();
			if (!info.isFile()) throw new AgentFailure("BAD_REQUEST", "not a regular file");
			if (info.size > MAX_CHAT_IMAGE_BYTES) {
				throw new AgentFailure("FILE_TOO_LARGE", "that image is too large");
			}
			const body = await readExactly(handle, info.size);
			if (sniffImageType(body) !== declared) {
				throw new AgentFailure("BAD_REQUEST", "not an image chat can show");
			}
			return { contentType: declared, body };
		} finally {
			await handle.close();
		}
	});
}

/**
 * Open `path` from a held handle on the home folder: an absolute path walks
 * from the home folder, a relative one from the verified project handle.
 * Every name is looked up without following a link, and a link is resolved
 * again from the held handles and refused if it leaves the home folder, so
 * a folder swapped for a link after the walk passed it is never followed
 * (SPEC.md §24.6). O_NONBLOCK keeps a named pipe from holding a thread
 * until a writer appears.
 */
async function openInHome(
	homeDir: string,
	project: OpenProject,
	path: string,
): Promise<FileHandle> {
	const home = await openDirectory(homeDir);
	project.adopt(home);
	const root = { dir: home, adopt: (handle: FileHandle) => project.adopt(handle) };
	let start = { dir: project.dir, walked: ["projects", project.slug] };
	let rel = path;
	if (path.startsWith("/")) {
		const inside =
			relativeInside(homeDir, path) ??
			relativeInside(await readlink(fdPath(home)), path);
		if (inside === null) {
			throw new AgentFailure("PATH_INVALID", "path leaves the home folder");
		}
		start = { dir: home, walked: [] };
		rel = inside;
	}
	const target = await locateFrom(root, start, rel);
	if (target.info === null) throw new AgentFailure("FILE_NOT_FOUND", "no such file");
	return openLocatedFile(target);
}

/** Read the whole file, refusing one that is no longer `size` bytes long. */
async function readExactly(handle: FileHandle, size: number): Promise<Buffer> {
	// Read one byte past the stat size, so a file that grew since is caught.
	const buffer = Buffer.alloc(size + 1);
	let length = 0;
	while (length < buffer.length) {
		const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
		if (bytesRead === 0) break;
		length += bytesRead;
	}
	if (length > size) {
		throw new AgentFailure("BAD_REQUEST", "that image changed while it was read");
	}
	return buffer.subarray(0, length);
}
