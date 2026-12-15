/**
 * The files Portikus puts in a project it creates (SPEC.md §7.2, §18.1):
 * the ignore lines for `.portikus/` working files and the
 * `.portikus/README.md` that explains checks. None of this is ever
 * committed (SPEC.md §12.5).
 */
import { constants } from "node:fs";
import {
	type FileHandle,
	lstat,
	mkdir,
	open,
	readdir,
	rmdir,
	unlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { HANDOFF_NOTES_DIR } from "@portikus/contracts";
import { locate } from "./beneath.js";
import { readBounded } from "./bounded-read.js";
import { errorCode } from "./errors.js";
import { readFileAt, writeFileAt } from "./files.js";
import { isInside, relativeInside } from "./inside.js";
import {
	fdPath,
	lstatAt,
	OpenProject,
	openDirAt,
	openDirectory,
} from "./project-dir.js";

/** Everything under `.portikus/` is working data except these two files. */
export const PORTIKUS_IGNORE_LINES = [
	".portikus/*",
	"!.portikus/checks.json",
	"!.portikus/README.md",
];

/** The README a new project gets under `.portikus/`. */
export const PORTIKUS_README = `# Portikus project files

Portikus keeps a few files for this project in this folder. Two of them
belong to the project and are saved in Git: this README and \`checks.json\`.
Everything else here (pasted images, for example) is working data that Git
ignores.

## Checks

A check is an ordinary command that tells you whether the project works,
such as running its tests or its linter. Portikus lists your checks in the
Checks pane, runs them in this project folder, and shows their output as
it happens. A check passes when its command exits with code 0 and fails
otherwise.

Checks live in \`checks.json\`:

\`\`\`json
{
  "checks": [
    { "id": "test", "name": "Tests", "command": "npm test" },
    { "id": "lint", "name": "Lint", "command": "npm run lint" }
  ]
}
\`\`\`

- \`id\` is a short name: lowercase letters, digits and dashes.
- \`name\` is what the Checks pane shows, up to 80 characters.
- \`command\` is run by the shell in this folder, exactly as if you typed it.
- No other fields are allowed.

Examples for other languages:

| Project | Command |
|---|---|
| Python tests | \`pytest\` |
| Python lint | \`ruff check .\` |
| Java with Maven | \`mvn -q test\` |
| Java with Gradle | \`./gradlew test\` |
| Anything with a Makefile | \`make test\` |

You can also add or edit checks from the Checks pane.

## For coding agents

When you add tests, a linter, a type checker or a build step to this
project, add or update a check in \`checks.json\` so the student can rerun
it. Keep each check to one command that exits non-zero on failure. Do not
add a check that always passes. Do not remove a student's checks without
saying so.
`;

/** The largest exclude file read; Git's own is a few hundred bytes. */
const MAX_EXCLUDE_BYTES = 1024 * 1024;

/**
 * Add the ignore lines to `.git/info/exclude`, which Git never tracks, so a
 * repository's own `.gitignore` is left alone. Adding them twice is
 * avoided by looking for the first line. `.git`, `.git/info` and the file
 * are each opened from the folder above without following a link, and the
 * file must be a regular file of one link, so a link or a hard link planted
 * in the project cannot redirect the write outside it (SPEC.md §24.6). A
 * project whose `.git` is not a real directory is left alone.
 */
export async function excludePortikusFiles(projectPath: string): Promise<void> {
	const held: FileHandle[] = [];
	try {
		const project = await openDirectory(projectPath);
		held.push(project);
		const git = await openDirAt(project, ".git").catch(unlessNotADirectory);
		if (git === null) return;
		held.push(git);
		await mkdir(fdPath(git, "info")).catch((error: unknown) => {
			if (errorCode(error) !== "EEXIST") throw error;
		});
		const info = await openDirAt(git, "info");
		held.push(info);
		const file = await open(
			fdPath(info, "exclude"),
			constants.O_RDWR |
				constants.O_CREAT |
				constants.O_APPEND |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK |
				constants.O_NOCTTY,
			0o644,
		);
		held.push(file);
		await appendIgnoreLines(file);
	} finally {
		await Promise.all(held.map((handle) => handle.close()));
	}
}

async function appendIgnoreLines(file: FileHandle): Promise<void> {
	if ((await file.stat()).nlink > 1)
		throw new Error("the exclude file has other links");
	const read = await readBounded(file, MAX_EXCLUDE_BYTES);
	if (read.status !== "ok")
		throw new Error("the exclude file is not a small regular file");
	const current = read.bytes.toString("utf8");
	if (current.split("\n").includes(PORTIKUS_IGNORE_LINES[0] as string)) return;
	const gap = current === "" || current.endsWith("\n") ? "" : "\n";
	await file.write(`${gap}${PORTIKUS_IGNORE_LINES.join("\n")}\n`);
}

/** A missing name, or one that is not a real directory, answers null. */
function unlessNotADirectory(error: unknown): null {
	const code = errorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") return null;
	throw error;
}

/**
 * Called after a write at `relPath`: an older Git project gets the exclude
 * lines the first time Portikus writes under `.portikus/`. A project
 * without a `.git` directory is left alone.
 */
export async function excludeOnPortikusWrite(
	projectPath: string,
	relPath: string,
): Promise<void> {
	if (!isInside(join(projectPath, ".portikus"), join(projectPath, relPath))) return;
	await excludePortikusFiles(projectPath);
}

/**
 * Write `.portikus/README.md` unless something is already there. A
 * `.portikus` that is not a real directory (a symlink from a template, say)
 * is left alone, so the write can never land outside the project.
 */
export async function writePortikusReadme(projectPath: string): Promise<void> {
	const dir = join(projectPath, ".portikus");
	try {
		if (!(await lstat(dir)).isDirectory()) return;
	} catch {
		await mkdir(dir);
	}
	try {
		// "wx" fails on anything already at the path, a symlink included.
		await writeFile(join(dir, "README.md"), PORTIKUS_README, { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** The names the web client gives pasted images (apps/web TerminalPane pastePath). */
const PASTE_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?\.(png|jpeg)$/;
/** The folders the web client makes for dropped files (apps/web terminalDrop). */
const DROP_FOLDER = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?$/;
export const PASTES_DIR = ".portikus/pastes";
const PASTE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Delete the regular files in the drop folder `name` older than the cap,
 * then the folder if it is empty and old. The folder is held open, so one
 * swapped for a link is never entered.
 */
async function removeOldDrops(
	pastes: FileHandle,
	name: string,
	now: number,
): Promise<void> {
	const folder = await openDirAt(pastes, name).catch(unlessNotADirectory);
	if (folder === null) return;
	let folderOld: boolean;
	try {
		folderOld = now - (await folder.stat()).mtimeMs > PASTE_MAX_AGE_MS;
		for (const child of await readdir(fdPath(folder))) {
			const info = await lstatAt(folder, child);
			if (info?.isFile() && now - info.mtimeMs > PASTE_MAX_AGE_MS) {
				await unlink(fdPath(folder, child)).catch(ignoreMissing);
			}
		}
	} finally {
		await folder.close();
	}
	// A folder changed within the cap may be mid-drop, so only old ones go.
	if (!folderOld) return;
	try {
		await rmdir(fdPath(pastes, name));
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOTEMPTY" && code !== "ENOENT" && code !== "ENOTDIR") throw error;
	}
}

function ignoreMissing(error: unknown): void {
	if (errorCode(error) !== "ENOENT") throw error;
}

/**
 * Delete pastes in `<project>/.portikus/pastes` last modified more than 7
 * days before `now`: pasted images, and the files inside the dated folders
 * that dropped files go to. Only regular files with those names go. Each
 * folder is held open and every name is looked up and removed from it, so
 * a folder that is, or becomes, a link is never followed (SPEC.md §24.6).
 */
export async function removeOldPastes(
	projectPath: string,
	now = Date.now(),
): Promise<void> {
	const held: FileHandle[] = [];
	try {
		const project = await openDirectory(projectPath);
		held.push(project);
		const portikus = await openDirAt(project, ".portikus").catch(unlessNotADirectory);
		if (portikus === null) return;
		held.push(portikus);
		const pastes = await openDirAt(portikus, "pastes").catch(unlessNotADirectory);
		if (pastes === null) return;
		held.push(pastes);
		for (const name of await readdir(fdPath(pastes))) {
			const info = await lstatAt(pastes, name);
			if (PASTE_NAME.test(name)) {
				if (info?.isFile() && now - info.mtimeMs > PASTE_MAX_AGE_MS) {
					await unlink(fdPath(pastes, name)).catch(ignoreMissing);
				}
			} else if (DROP_FOLDER.test(name) && info?.isDirectory()) {
				await removeOldDrops(pastes, name, now);
			}
		}
	} finally {
		await Promise.all(held.map((handle) => handle.close()));
	}
}

/** A real directory at `path`, made if missing; a symlink or a file there refuses the write. */
async function realDirectory(path: string): Promise<void> {
	try {
		if (!(await lstat(path)).isDirectory()) throw new Error("not a directory");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		await mkdir(path);
	}
}

/** `2026-11-14T10-20-30Z`: the UTC second, with no colons for other systems' file names. */
function noteStamp(now: Date): string {
	return now
		.toISOString()
		.replace(/\.\d{3}Z$/, "Z")
		.replaceAll(":", "-");
}

/**
 * Save a handoff note as `.portikus/handoffs/<UTC time>.md` and return its
 * project-relative path (SPEC.md §10.8). Never replaces a file, and never
 * follows a symlinked `.portikus` or `handoffs` out of the project. The
 * ignore lines go in first, so the note is never offered to Git.
 */
export async function writeHandoffNote(
	projectPath: string,
	markdown: string,
	now = new Date(),
): Promise<string> {
	await realDirectory(join(projectPath, ".portikus"));
	await realDirectory(join(projectPath, HANDOFF_NOTES_DIR));
	await excludeOnPortikusWrite(projectPath, HANDOFF_NOTES_DIR);
	const stamp = noteStamp(now);
	for (let attempt = 0; ; attempt += 1) {
		const name = attempt === 0 ? `${stamp}.md` : `${stamp}-${attempt}.md`;
		const relPath = `${HANDOFF_NOTES_DIR}/${name}`;
		try {
			await writeFile(join(projectPath, relPath), markdown, { flag: "wx" });
			return relPath;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 99)
				throw error;
		}
	}
}

/**
 * A handoff note's path relative to the project, refusing any path that is
 * absolute, climbs with `..`, or lands outside `<project>/.portikus/handoffs/`,
 * since a recorded path could have been planted (SPEC.md §24).
 */
function handoffNotePath(projectPath: string, relPath: string): string {
	if (isAbsolute(relPath) || relPath.split(/[\\/]/).includes("..")) {
		throw new Error("not a handoff note path");
	}
	const dir = resolve(projectPath, HANDOFF_NOTES_DIR);
	const file = resolve(projectPath, relPath);
	// Strictly below the directory: the directory itself is not a note.
	if (!relativeInside(dir, file)) throw new Error("not a handoff note path");
	return relative(projectPath, file);
}

/**
 * Run `work` on the project folder, held open, so the file helpers walk the
 * note's path from a handle and not by name. The path is the chat's own
 * working directory, so it is trusted (SPEC.md §24.6).
 */
async function withNoteProject<T>(
	projectPath: string,
	work: (project: OpenProject) => Promise<T>,
): Promise<T> {
	const dir = await openDirectory(projectPath);
	const project = new OpenProject(basename(projectPath), dir, dir, "");
	try {
		return await work(project);
	} finally {
		await project.close();
	}
}

/**
 * Read a saved handoff note the way the file API reads a project file: an
 * ordinary file with one link, within the editor's size limit, and never
 * through a symlink (SPEC.md §11.2, §24.6).
 */
export async function readHandoffNote(
	projectPath: string,
	relPath: string,
): Promise<string> {
	const note = handoffNotePath(projectPath, relPath);
	const { body } = await withNoteProject(projectPath, (project) =>
		readFileAt(project, note, { noLinks: true }),
	);
	return (body as Buffer).toString("utf8");
}

/**
 * Replace a saved handoff note's text, by rename, as the file API saves a
 * file. A linked `.portikus` or `handoffs` folder is refused first, because
 * the write itself would follow a link that stays in the project.
 */
export async function rewriteHandoffNote(
	projectPath: string,
	relPath: string,
	markdown: string,
): Promise<void> {
	const note = handoffNotePath(projectPath, relPath);
	await withNoteProject(projectPath, async (project) => {
		await locate(project, dirname(note), { follow: false, noLinks: true });
		await writeFileAt(project, note, Readable.from([Buffer.from(markdown, "utf8")]), {
			ifMatch: "*",
		});
	});
}
