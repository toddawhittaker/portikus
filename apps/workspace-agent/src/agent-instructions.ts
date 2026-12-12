/**
 * Give the coding agents' home instruction files back to the student
 * (SPEC.md §3). The platform's guidance now lives in system
 * files the workspace controller writes at every start, so the copies an
 * older agent put in the home folder are taken out again, and nothing a
 * student wrote is touched.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { MAX_EDITOR_FILE_BYTES } from "@portikus/contracts";
import { type BoundedRead, readBounded } from "./bounded-read.js";
import { errorCode } from "./errors.js";

/** Codex's global instructions file, relative to the home folder. */
export const CODEX_INSTRUCTIONS = ".codex/AGENTS.md";

/** Claude Code's user memory file, relative to the home folder. */
export const CLAUDE_INSTRUCTIONS = ".claude/CLAUDE.md";

/** The one line an older agent wrote into the Claude file. */
const CLAUDE_IMPORT_LINE = "@~/.codex/AGENTS.md";

/**
 * SHA-256 of every template an older image shipped and an older agent
 * copied to ~/.codex/AGENTS.md. Only an unchanged copy is removed.
 */
const PAST_TEMPLATE_HASHES: readonly string[] = [
	"68e96566d0fd28c6161f9839c4e55d99b3cf208eeba6fa1e03374d0b22475bcb",
	"d1a0de6225863daf3555d18c40511eeb926fce732d61523d47849cbc9e1349bf",
];

/**
 * Read a regular file without following a symbolic link. Null if it is absent,
 * not a plain file (a pipe, a device, a link, a folder), or larger than an
 * instruction file can be: the home folder is the student's, and none of
 * these may block the agent's start or fill its memory (SPEC.md §24.2).
 */
async function readPlainFile(path: string): Promise<string | null> {
	let read: BoundedRead;
	try {
		read = await readBounded(path, MAX_EDITOR_FILE_BYTES, { noFollow: true });
	} catch (error) {
		if (errorCode(error) === "ENOENT") return null;
		throw error;
	}
	return read.status === "ok" ? read.bytes.toString("utf8") : null;
}

/** Unlink only if the path is still a regular file, never a link; false when it was skipped. */
async function unlinkPlainFile(path: string): Promise<boolean> {
	if (!(await lstat(path)).isFile()) return false;
	await unlink(path);
	return true;
}

/**
 * Replace a regular file's text. False, with nothing written, if the file
 * was swapped for a pipe, a device or a link since it was read: O_NOFOLLOW
 * refuses a link, and O_NONBLOCK keeps a pipe from holding the open or the
 * write (SPEC.md §24.2). Truncation waits until the open handle is known
 * to be a regular file.
 */
async function rewritePlainFile(path: string, text: string): Promise<boolean> {
	let handle: FileHandle;
	try {
		handle = await open(
			path,
			constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
		);
	} catch (error) {
		// A link, or a pipe with no reader.
		if (errorCode(error) === "ELOOP" || errorCode(error) === "ENXIO") return false;
		throw error;
	}
	try {
		if (!(await handle.stat()).isFile()) return false;
		await handle.truncate(0);
		await handle.writeFile(text);
		return true;
	} finally {
		await handle.close();
	}
}

/**
 * Remove the platform's own leftovers from the home folder. Returns the
 * files it changed. Symbolic links are never followed or replaced.
 */
export async function returnHomeInstructions(
	homeDir: string,
	pastHashes: readonly string[] = PAST_TEMPLATE_HASHES,
): Promise<string[]> {
	const changed: string[] = [];

	const codex = join(homeDir, CODEX_INSTRUCTIONS);
	const codexText = await readPlainFile(codex);
	if (codexText !== null) {
		const hash = createHash("sha256").update(codexText).digest("hex");
		if (pastHashes.includes(hash)) {
			if (await unlinkPlainFile(codex)) changed.push(CODEX_INSTRUCTIONS);
		}
	}

	// The import line stays while a student's Codex file does, so Claude Code keeps reading it.
	const codexGone = await lstat(codex).then(
		() => false,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return true;
			throw error;
		},
	);

	const claude = join(homeDir, CLAUDE_INSTRUCTIONS);
	const claudeText = codexGone ? await readPlainFile(claude) : null;
	if (claudeText !== null) {
		const lines = claudeText.split("\n");
		const kept = lines.filter((line) => line !== CLAUDE_IMPORT_LINE);
		if (kept.length !== lines.length) {
			const rest = kept.join("\n");
			const done =
				rest.trim() === ""
					? await unlinkPlainFile(claude)
					: await rewritePlainFile(claude, rest);
			if (done) changed.push(CLAUDE_INSTRUCTIONS);
		}
	}
	return changed;
}
