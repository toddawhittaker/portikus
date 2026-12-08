/**
 * One side of a file diff and how a pair of sides becomes a `GitDiff`
 * (SPEC.md §12.6). Shared by the HEAD, Git-ref and recovery-point diffs.
 */

import type { FileHandle } from "node:fs/promises";
import { type GitDiff, MAX_DIFF_SIDE_BYTES } from "@portikus/contracts";
import { locate, openLocatedFile } from "./beneath.js";
import { type BoundedRead, readBounded } from "./bounded-read.js";
import type { OpenProject } from "./project-dir.js";

const SNIFF_BYTES = 8 * 1024;

export interface Side {
	content: Buffer | null;
	tooLarge: boolean;
}

export const MISSING: Side = { content: null, tooLarge: false };

/**
 * Read the working-tree side, capped at `MAX_DIFF_SIDE_BYTES` even if the
 * file grows meanwhile. Anything but a regular file has no side.
 */
export async function readWorkingTree(path: string): Promise<Side> {
	let read: BoundedRead;
	try {
		read = await readBounded(path, MAX_DIFF_SIDE_BYTES);
	} catch {
		// Gone, or a link that leads nowhere usable.
		return MISSING;
	}
	return sideOf(read);
}

/**
 * The working-tree side of `relPath`, read through the handle the walk
 * opened rather than by path, so a name swapped for a link after the walk
 * reads nothing. With `noLinks`, a link or a file with a second hard link
 * has no side, as it could alias a hidden file (SPEC.md §24.6).
 */
export async function readWorkingTreeAt(
	project: OpenProject,
	relPath: string,
	options: { noLinks?: boolean },
): Promise<Side> {
	let handle: FileHandle;
	try {
		const target = await locate(project, relPath, {
			follow: true,
			noLinks: options.noLinks,
		});
		if (!target.info) return MISSING;
		handle = await openLocatedFile(target);
	} catch {
		return MISSING;
	}
	try {
		const info = await handle.stat();
		if (options.noLinks && info.nlink !== 1) return MISSING;
		return sideOf(await readBounded(handle, MAX_DIFF_SIDE_BYTES));
	} catch {
		return MISSING;
	} finally {
		await handle.close();
	}
}

function sideOf(read: BoundedRead): Side {
	if (read.status === "too-large") return { content: null, tooLarge: true };
	if (read.status !== "ok") return MISSING;
	return { content: read.bytes, tooLarge: false };
}

function isBinary(side: Side): boolean {
	return side.content?.subarray(0, SNIFF_BYTES).includes(0) ?? false;
}

function diffStatus(
	before: Side,
	after: Side,
	unmerged: boolean,
	origPath: string | undefined,
): GitDiff["status"] {
	if (unmerged) return "U";
	if (origPath) return "R";
	if (before.content === null && !before.tooLarge) return "A";
	if (after.content === null && !after.tooLarge) return "D";
	if (
		before.content !== null &&
		after.content !== null &&
		before.content.equals(after.content)
	)
		return "unchanged";
	return "M";
}

export function finishDiff(
	before: Side,
	after: Side,
	unmerged: boolean,
	origPath: string | undefined,
): GitDiff {
	const tooLarge = before.tooLarge || after.tooLarge;
	const binary = !tooLarge && (isBinary(before) || isBinary(after));
	const hide = tooLarge || binary;
	return {
		status: diffStatus(before, after, unmerged, origPath),
		...(origPath ? { oldPath: origPath } : {}),
		before: hide || before.content === null ? null : before.content.toString("utf8"),
		after: hide || after.content === null ? null : after.content.toString("utf8"),
		binary,
		tooLarge,
	};
}
