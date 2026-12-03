import { isAbsolute, relative, sep } from "node:path";

/**
 * The path of `path` below `root`, or null when it is not inside it. The root
 * itself gives "". A name that merely starts with `..` (`..notes.md`) is
 * inside; `root2` is not inside `root` (SPEC.md §24.6).
 */
export function relativeInside(root: string, path: string): string | null {
	const rel = relative(root, path);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	return rel;
}

/** True when `path` is `root` or lies below it. Both are compared as paths, not as text. */
export function isInside(root: string, path: string): boolean {
	return relativeInside(root, path) !== null;
}

/**
 * True for an archive member name that stays inside the folder it is
 * extracted into: not empty, no NUL byte, not absolute and no `..` segment
 * (SPEC.md §24.6). A colon is a legal character in a Linux file name, so a
 * drive prefix is not refused here; the zip extractor adds that check.
 */
export function safeArchiveName(name: string): boolean {
	if (name === "" || name.includes("\0")) return false;
	if (name.startsWith("/")) return false;
	return !name.split("/").includes("..");
}
