import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
	access,
	chmod,
	type FileHandle,
	lstat,
	mkdir,
	readdir,
	readlink,
	rename,
	rm,
	rmdir,
} from "node:fs/promises";
import { join } from "node:path";
import {
	type AgentCreateRecoveryPointResponse,
	type AgentRecoveryArchiveList,
	RECOVERY_ASIDE_PREFIX,
} from "@portikus/contracts";
import { AgentFailure, isMissing, isNoSpace } from "./errors.js";
import { safeArchiveName } from "./inside.js";
import { fdPath, type OpenProject, openDirAt, withProject } from "./project-dir.js";
import { projectsDir } from "./projects.js";
import { readArchive, writeArchive } from "./recovery-archive.js";
import { loadRecoveryMatcher, type RecoveryMatcher } from "./workspace-ignore.js";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where the recovery volume is and whose projects it holds. */
export interface RecoveryPaths {
	homeDir: string;
	recoveryRoot: string;
}

/**
 * One operation per project at a time. A second one is refused rather than
 * queued, so the API and the worker racing each other see `BUSY`.
 */
export class RecoveryLocks {
	private readonly held = new Set<string>();

	async run<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
		if (this.held.has(projectId)) {
			throw new AgentFailure(
				"BUSY",
				"another recovery operation is running on this project",
			);
		}
		this.held.add(projectId);
		try {
			return await operation();
		} finally {
			this.held.delete(projectId);
		}
	}
}

export interface ProjectWalk {
	/** Included paths, relative to the project, parents before children. */
	paths: string[];
	/** SHA-256 over every included entry's path, type, size, mtime, mode and link target. */
	fingerprint: string;
}

interface WalkEntry {
	info: Awaited<ReturnType<typeof lstat>>;
	type: "dir" | "file" | "link";
	target: string | null;
	children: string[] | null;
}

/** One entry of a project walk, or null when the point leaves it out. */
async function walkEntry(
	projectPath: string,
	rel: string,
	matcher: RecoveryMatcher,
): Promise<WalkEntry | null> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(join(projectPath, rel));
	} catch (error) {
		if (isMissing(error) || isDenied(error)) return null;
		throw error;
	}
	if (info.isDirectory()) {
		if (matcher.excludes(`${rel}/`)) return null;
		// Unreadable (say a database's 0700 data directory) or removed while
		// walking: left out, as tar --ignore-failed-read leaves out a file.
		const children = await readdirOrNull(join(projectPath, rel));
		if (children === null) return null;
		return { info, type: "dir", target: null, children };
	}
	if (info.isSymbolicLink()) {
		if (matcher.excludes(rel)) return null;
		const target = await readlink(join(projectPath, rel));
		return { info, type: "link", target, children: null };
	}
	if (info.isFile()) {
		if (matcher.excludes(rel)) return null;
		return { info, type: "file", target: null, children: null };
	}
	return null;
}

/**
 * List what a point of this project holds, using `lstat` only: a symlink is
 * an entry of its own and is never descended into. Sockets, FIFOs and
 * devices are left out.
 */
export async function walkProject(
	projectPath: string,
	matcher: RecoveryMatcher,
): Promise<ProjectWalk> {
	const paths: string[] = [];
	const lines: string[] = [];
	const visit = async (dirRel: string, names: string[]): Promise<void> => {
		names.sort();
		for (const name of names) {
			const rel = dirRel === "" ? name : `${dirRel}/${name}`;
			const entry = await walkEntry(projectPath, rel, matcher);
			if (entry === null) continue;
			const { info, type, target, children } = entry;
			paths.push(rel);
			lines.push(
				JSON.stringify([
					rel,
					type,
					type === "dir" ? 0 : info.size,
					info.mtimeMs,
					info.mode,
					target,
				]),
			);
			if (children !== null) await visit(rel, children);
		}
	};
	const top = await readdirOrNull(projectPath);
	if (top === null) throw new AgentFailure("PROJECT_NOT_FOUND", "no such project");
	await visit("", top);
	lines.sort();
	const hash = createHash("sha256");
	for (const line of lines) hash.update(`${line}\n`);
	return { paths, fingerprint: hash.digest("hex") };
}

export interface CreatePointInput {
	slug: string;
	projectId: string;
	pointId: string;
	skipIfFingerprint?: string;
}

/**
 * Make a point, or nothing when the project's fingerprint equals
 * `skipIfFingerprint` (SPEC.md §15.6). The archive is written to a
 * `.partial` file and renamed once complete; a full volume becomes
 * `STORAGE_FULL` and leaves no file behind.
 */
export async function createRecoveryPoint(
	paths: RecoveryPaths,
	input: CreatePointInput,
	signal?: AbortSignal,
): Promise<AgentCreateRecoveryPointResponse> {
	assertId(input.projectId);
	assertId(input.pointId);
	// The walk and the archive both read the open project, so a folder renamed
	// or swapped in at the slug meanwhile is never captured (SPEC.md §7.6, §24.6).
	return withProject(paths.homeDir, input.slug, async (project) => {
		const projectPath = fdPath(project.dir);
		const matcher = await loadRecoveryMatcher(projectPath);
		const walk = await walkProject(projectPath, matcher);
		if (input.skipIfFingerprint === walk.fingerprint) {
			return { created: false, fingerprint: walk.fingerprint };
		}
		signal?.throwIfAborted();
		const dir = await pointDirectory(paths.recoveryRoot, input.projectId, true);
		const final = join(dir, `${input.pointId}.tar.zst`);
		const partial = `${final}.partial`;
		try {
			const written = await writeArchive(projectPath, walk.paths, partial, signal);
			await rename(partial, final);
			return { created: true, ...written, fingerprint: walk.fingerprint };
		} catch (error) {
			await rm(partial, { force: true });
			if (isNoSpace(error)) {
				throw new AgentFailure("STORAGE_FULL", "recovery storage is full");
			}
			throw error;
		}
	});
}

export interface RestorePointInput {
	slug: string;
	projectId: string;
	pointId: string;
	sha256: string;
}

/**
 * Put a point back into the existing project directory, whose inode and
 * creation time are the project's identity (SPEC.md §7.6, §15.8). The archive must match its
 * recorded SHA-256 and hold no absolute or `..` member before anything is
 * extracted (SPEC.md §24.6). Excluded paths such as `node_modules` stay as
 * they are.
 */
export async function restoreRecoveryPoint(
	paths: RecoveryPaths,
	input: RestorePointInput,
): Promise<void> {
	assertId(input.projectId);
	assertId(input.pointId);
	// The project and the projects root stay open for the whole restore and
	// every step goes through them, so a folder renamed or swapped in at the
	// slug meanwhile is never touched (SPEC.md §7.6, §24.6).
	await withProject(paths.homeDir, input.slug, (project) =>
		restoreInto(project, paths.recoveryRoot, input),
	);
}

async function restoreInto(
	project: OpenProject,
	recoveryRoot: string,
	input: RestorePointInput,
): Promise<void> {
	const projectPath = fdPath(project.dir);
	const dir = await pointDirectory(recoveryRoot, input.projectId, false);
	const archive = join(dir, `${input.pointId}.tar.zst`);

	const listed = await readArchive(archive, ["--list", "-P", "--quoting-style=escape"]);
	if (listed.sha256 !== input.sha256) {
		throw new AgentFailure(
			"RECOVERY_POINT_INVALID",
			"the recovery point does not match its record",
		);
	}
	const names = listed.stdout.toString("utf8").split("\n");
	// tar ends each name with a newline, so the last piece of the split is blank.
	if (names.at(-1) === "") names.pop();
	for (const name of names) {
		if (!safeArchiveName(name)) {
			throw new AgentFailure(
				"RECOVERY_POINT_INVALID",
				"the recovery point holds an unsafe path",
			);
		}
	}

	// These names fail the slug pattern, so project discovery never lists them.
	const stagingName = `${STAGING_PREFIX}${input.pointId}`;
	const staging = fdPath(project.root, stagingName);
	const asideName = `${RECOVERY_ASIDE_PREFIX}${input.pointId}`;
	const aside = fdPath(project.root, asideName);
	// An aside copy may be the only copy of a failed restore's files. An
	// empty one holds nothing, and rmdir refuses a folder that is not empty.
	if (await exists(aside)) {
		await rmdir(aside).catch(() => undefined);
	}
	if (await exists(aside)) {
		throw new AgentFailure(
			"ROLLBACK_COPY_EXISTS",
			"a previous restore left files set aside",
		);
	}
	await rm(staging, { recursive: true, force: true });
	await mkdir(staging, { mode: 0o700 });
	try {
		// Held from here on: a link put at the name after the mkdir is refused,
		// and tar starts inside the folder that was made.
		const stagingPath = fdPath(await openMade(project, stagingName));
		const extracted = await readArchive(
			archive,
			["--extract", "--no-same-owner", "--preserve-permissions"],
			{ cwd: stagingPath },
		);
		// Hashed again while extracting, so an archive swapped after the first
		// check never reaches the project.
		if (extracted.sha256 !== input.sha256) {
			throw new AgentFailure(
				"RECOVERY_POINT_INVALID",
				"the recovery point does not match its record",
			);
		}
		// Kept when either the point's rules or today's rules exclude it, so
		// nothing that no point ever held is moved aside.
		const pointRules = await loadRecoveryMatcher(stagingPath);
		const todayRules = await loadRecoveryMatcher(projectPath);
		const matcher: RecoveryMatcher = {
			excludes: (path) => pointRules.excludes(path) || todayRules.excludes(path),
		};
		await swapIn(project, stagingPath, asideName, matcher);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/** Remove one point's archive. A point already gone is not an error. */
export async function deleteRecoveryPoint(
	recoveryRoot: string,
	projectId: string,
	pointId: string,
): Promise<void> {
	assertId(projectId);
	assertId(pointId);
	const dir = join(recoveryRoot, projectId);
	if (!(await isRealDirectory(dir))) return;
	await rm(join(dir, `${pointId}.tar.zst`), { force: true });
	await rm(join(dir, `${pointId}.tar.zst.partial`), { force: true });
}

/** Remove every point of a project. `rm` removes a symlink, never its target. */
export async function deleteProjectRecoveryPoints(
	recoveryRoot: string,
	projectId: string,
): Promise<void> {
	assertId(projectId);
	await rm(join(recoveryRoot, projectId), { recursive: true, force: true });
}

const ARCHIVE_NAME =
	/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.tar\.zst(\.partial)?$/i;

/**
 * Every archive and `.partial` file in uuid-named project folders, with its
 * modification time. Other names and anything that is not a real file or
 * directory are skipped, so a link is never followed.
 */
export async function listRecoveryArchives(
	recoveryRoot: string,
): Promise<AgentRecoveryArchiveList["archives"]> {
	if (!(await isRealDirectory(recoveryRoot))) {
		throw new AgentFailure("INTERNAL", "recovery storage is not available");
	}
	const archives: AgentRecoveryArchiveList["archives"] = [];
	for (const project of await readdir(recoveryRoot, { withFileTypes: true })) {
		if (!project.isDirectory() || !UUID.test(project.name)) continue;
		const files = await readdirEntriesOrEmpty(join(recoveryRoot, project.name));
		for (const file of files) {
			const match = ARCHIVE_NAME.exec(file.name);
			if (!file.isFile() || !match) continue;
			let info: Awaited<ReturnType<typeof lstat>>;
			try {
				info = await lstat(join(recoveryRoot, project.name, file.name));
			} catch (error) {
				if (isMissing(error)) continue;
				throw error;
			}
			archives.push({
				projectId: project.name,
				pointId: match[1] as string,
				modifiedAt: info.mtime.toISOString(),
			});
		}
	}
	return archives;
}

async function readdirEntriesOrEmpty(path: string): Promise<Dirent[]> {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
}

const STAGING_PREFIX = ".portikus-restore-";
const LEFTOVER =
	/^\.portikus-restore-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Remove staging directories a crashed restore left in `~/projects`: only
 * real directories with exactly that name, and `rm` never follows a link
 * inside them. Aside directories are kept, since one may be the only copy
 * of a student's files. Returns how many were removed.
 */
export async function removeRestoreLeftovers(homeDir: string): Promise<number> {
	const root = projectsDir(homeDir);
	let entries: Dirent[];
	try {
		entries = await readdir(root, { withFileTypes: true });
	} catch (error) {
		if (isMissing(error)) return 0;
		throw error;
	}
	let removed = 0;
	for (const entry of entries) {
		if (!entry.isDirectory() || !LEFTOVER.test(entry.name)) continue;
		await rm(join(root, entry.name), { recursive: true, force: true });
		removed += 1;
	}
	return removed;
}

export function assertId(id: string): void {
	if (!UUID.test(id)) {
		throw new AgentFailure("BAD_REQUEST", "invalid id");
	}
}

/**
 * The project's directory on the recovery volume, 0700. It must be a real
 * directory, so a symlink planted there cannot send archives elsewhere.
 */
export async function pointDirectory(
	root: string,
	projectId: string,
	create: boolean,
): Promise<string> {
	if (!(await isRealDirectory(root))) {
		throw new AgentFailure("INTERNAL", "recovery storage is not available");
	}
	const dir = join(root, projectId);
	if (create) {
		try {
			await mkdir(dir, { mode: 0o700 });
		} catch (error) {
			if (isNoSpace(error)) {
				throw new AgentFailure("STORAGE_FULL", "recovery storage is full");
			}
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	if (!(await isRealDirectory(dir))) {
		if (create) throw new AgentFailure("INTERNAL", "recovery storage is not usable");
		throw new AgentFailure("RECOVERY_POINT_INVALID", "no such recovery point");
	}
	return dir;
}

async function isRealDirectory(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Hold the folder just made at `name` in the projects root, closing it with
 * the project. A link swapped in after the mkdir is refused.
 */
async function openMade(project: OpenProject, name: string): Promise<FileHandle> {
	try {
		return project.adopt(await openDirAt(project.root, name));
	} catch {
		throw new AgentFailure("INTERNAL", "a restore folder changed while it was made");
	}
}

/** One undoable step of a restore; undone in reverse order. */
type Step =
	| { kind: "moved"; from: string; to: string }
	| { kind: "removedDir"; path: string; mode: number }
	| { kind: "chmod"; path: string; mode: number };

/**
 * Replace the project's included entries with the staged ones. Current
 * entries are moved into `aside` (same filesystem), staged ones moved in,
 * and on any failure every step is undone. When the undo itself fails the
 * aside directory is kept and the error is `RESTORE_INCOMPLETE`.
 */
async function swapIn(
	project: OpenProject,
	staging: string,
	asideName: string,
	matcher: RecoveryMatcher,
): Promise<void> {
	const projectPath = fdPath(project.dir);
	const aside = fdPath(project.root, asideName);
	const steps: Step[] = [];
	try {
		await mkdir(aside, { mode: 0o700 });
		const asidePath = fdPath(await openMade(project, asideName));
		await moveAside(projectPath, asidePath, "", matcher, steps);
		await moveInto(staging, projectPath, steps);
	} catch (error) {
		try {
			for (const step of steps.reverse()) await undo(step);
		} catch {
			throw new AgentFailure(
				"RESTORE_INCOMPLETE",
				"the project may be partly restored",
			);
		}
		await rm(aside, { recursive: true, force: true });
		if (isNoSpace(error)) {
			throw new AgentFailure("STORAGE_FULL", "there is not enough space to restore");
		}
		throw error;
	}
	await rm(aside, { recursive: true, force: true });
}

async function undo(step: Step): Promise<void> {
	if (step.kind === "moved") await rename(step.to, step.from);
	else if (step.kind === "removedDir") await mkdir(step.path, { mode: step.mode });
	else await chmod(step.path, step.mode);
}

/**
 * Move every entry a point would hold into `aside`. Files and links are
 * renamed, never followed. A directory that is excluded or unreadable is
 * kept as it is, as is an unreadable file, and a directory that still has
 * kept children stays in place.
 */
async function moveAside(
	projectPath: string,
	aside: string,
	dirRel: string,
	matcher: RecoveryMatcher,
	steps: Step[],
): Promise<void> {
	const names = await readdirOrNull(
		dirRel === "" ? projectPath : join(projectPath, dirRel),
	);
	if (names === null) return;
	for (const name of names) {
		const rel = dirRel === "" ? name : `${dirRel}/${name}`;
		await moveEntryAside(projectPath, aside, rel, matcher, steps);
	}
}

/** Move one entry aside, unless it is excluded, unreadable, or gone. */
async function moveEntryAside(
	projectPath: string,
	aside: string,
	rel: string,
	matcher: RecoveryMatcher,
	steps: Step[],
): Promise<void> {
	const path = join(projectPath, rel);
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(path);
	} catch (error) {
		if (isMissing(error) || isDenied(error)) return;
		throw error;
	}
	if (info.isDirectory()) {
		if (matcher.excludes(`${rel}/`)) return;
		if ((await readdirOrNull(path)) === null) return;
		await moveDirectoryAside(projectPath, aside, rel, matcher, steps, info.mode);
		return;
	}
	if (!info.isFile() && !info.isSymbolicLink()) return;
	if (matcher.excludes(rel)) return;
	// tar skips an unreadable file, so no point holds it.
	if (info.isFile() && !(await readable(path))) return;
	const to = join(aside, rel);
	await rename(path, to);
	steps.push({ kind: "moved", from: path, to });
}

/** Move a directory's contents aside, then remove it unless kept children remain. */
async function moveDirectoryAside(
	projectPath: string,
	aside: string,
	rel: string,
	matcher: RecoveryMatcher,
	steps: Step[],
	mode: number,
): Promise<void> {
	const path = join(projectPath, rel);
	await mkdir(join(aside, rel), { mode: 0o700 });
	await moveAside(projectPath, aside, rel, matcher, steps);
	try {
		await rmdir(path);
		steps.push({ kind: "removedDir", path, mode: mode & 0o7777 });
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
	}
}

/**
 * Move staged entries into the project. A directory on both sides is
 * merged, checked with `lstat` so a link is never entered. Anything else
 * still in the project was kept on purpose (excluded or unreadable), so it
 * wins over a same-named staged entry, such as a `build` file against an
 * excluded `build/` directory.
 */
async function moveInto(from: string, to: string, steps: Step[]): Promise<void> {
	for (const name of await readdir(from)) {
		const source = join(from, name);
		const target = join(to, name);
		const sourceInfo = await lstat(source);
		let targetInfo: Awaited<ReturnType<typeof lstat>> | null = null;
		try {
			targetInfo = await lstat(target);
		} catch (error) {
			if (!isMissing(error)) continue;
		}
		if (sourceInfo.isDirectory() && targetInfo?.isDirectory()) {
			await moveInto(source, target, steps);
			const mode = sourceInfo.mode & 0o7777;
			const was = targetInfo.mode & 0o7777;
			if (mode !== was) {
				await chmod(target, mode);
				steps.push({ kind: "chmod", path: target, mode: was });
			}
			continue;
		}
		if (targetInfo) continue;
		await rename(source, target);
		steps.push({ kind: "moved", from: source, to: target });
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

async function readable(path: string): Promise<boolean> {
	try {
		await access(path, constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

/** A directory's names, or null when it is unreadable or gone. */
async function readdirOrNull(path: string): Promise<string[] | null> {
	try {
		return await readdir(path);
	} catch (error) {
		if (isMissing(error) || isDenied(error)) return null;
		throw error;
	}
}

function isDenied(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EACCES" || code === "EPERM";
}
