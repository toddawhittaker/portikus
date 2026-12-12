/**
 * Paths below an open project, resolved one component at a time from held
 * directory handles (SPEC.md §24.6). Every component is looked up with
 * `O_NOFOLLOW` from the handle of the folder above it. A link is never
 * followed by the kernel: for the owner's reads its target is read and
 * walked again from the project's handle, and refused if it climbs out, so
 * a link cannot reach outside the project and a folder swapped mid-walk
 * cannot redirect the steps after it.
 */
import { constants, type Stats } from "node:fs";
import {
	type FileHandle,
	open,
	readdir,
	readlink,
	rmdir,
	unlink,
} from "node:fs/promises";
import { isAbsolute } from "node:path";
import { ProjectPath } from "@portikus/contracts";
import { AgentFailure, errorCode } from "./errors.js";
import { relativeInside } from "./inside.js";
import { fdPath, lstatAt, type OpenProject, openDirAt } from "./project-dir.js";

/** Links followed on one walk before it is refused as a loop, as the kernel's own limit. */
const MAX_LINK_HOPS = 40;

/** A located target: one name inside an open folder of the project. */
export interface Located {
	/** The open folder that holds the target, or the target itself when `name` is "". */
	parent: FileHandle;
	name: string;
	/** The target's path below the project, every link resolved except a final kept one. */
	rel: string;
	/** The target, unfollowed; null when nothing has that name. */
	info: Stats | null;
}

function invalid(message = "invalid path"): AgentFailure {
	return new AgentFailure("PATH_INVALID", message);
}

function leaves(): AgentFailure {
	return invalid("path leaves the project");
}

function notFound(): AgentFailure {
	return new AgentFailure("FILE_NOT_FOUND", "no such file or directory");
}

function segments(path: string): string[] {
	return path.split("/").filter((segment) => segment !== "" && segment !== ".");
}

/**
 * Find `relPath` in the project. With `follow`, a final link is followed
 * like the ones before it; without, it is returned as itself. With
 * `noLinks`, any link at all answers as missing, and so does a final
 * regular file with more than one link, which could be an alias of a hidden
 * file (SPEC.md §24.6). Handles opened on the way close with the project.
 * With `absentBelowMissing`, a folder missing partway down means the target
 * is absent: `info` is null and `rel` is the whole path. Nothing below a
 * missing folder is looked at, and a `..` after it is refused, so a missing
 * folder never leads anywhere else.
 */
export async function locate(
	project: OpenProject,
	relPath: string,
	options: { follow: boolean; noLinks?: boolean; absentBelowMissing?: boolean },
): Promise<Located> {
	if (relPath !== "" && !ProjectPath.safeParse(relPath).success) throw invalid();
	return walkTo(new Walk(project, segments(relPath)), options);
}

/** A held folder that walks stay inside, and that closes what they open. */
export type WalkRoot = Pick<OpenProject, "dir" | "adopt">;

/**
 * Find `relPath`, following every link, in a folder `walked` (names below
 * `root`) that is already held open as `start`. Links are resolved from held
 * handles the same way as in a project, so nothing outside `root` is
 * reached, and a folder swapped for a link mid-walk is never entered.
 */
export async function locateFrom(
	root: WalkRoot,
	start: { dir: FileHandle; walked: readonly string[] },
	relPath: string,
): Promise<Located> {
	return walkTo(new Walk(root, segments(relPath), start), { follow: true });
}

async function walkTo(
	walk: Walk,
	options: { follow: boolean; noLinks?: boolean; absentBelowMissing?: boolean },
): Promise<Located> {
	for (let name = walk.next(); name !== undefined; name = walk.next()) {
		if (name === "..") {
			await walk.up();
			continue;
		}
		const last = walk.atEnd();
		const info = await lstatAt(walk.current, name).catch(() => {
			throw invalid();
		});
		const found = { parent: walk.current, name, rel: walk.relOf(name), info };
		if (info === null) {
			if (!last) {
				if (!options.absentBelowMissing) throw notFound();
				return { ...found, rel: walk.relBelow(name) };
			}
			return found;
		}
		if (info.isSymbolicLink()) {
			if (options.noLinks) throw notFound();
			if (last && !options.follow) return found;
			await walk.followLink(name);
			continue;
		}
		if (last) {
			if (options.noLinks && info.isFile() && info.nlink > 1) throw notFound();
			return found;
		}
		if (!info.isDirectory()) throw invalid();
		await walk.down(name);
	}
	// A link that ends in `..` or `.` named a folder already walked.
	return {
		parent: walk.current,
		name: "",
		rel: walk.relOf(""),
		info: await walk.current.stat(),
	};
}

/** Where a walk has got to: the real folders passed, and the names still to go. */
class Walk {
	current: FileHandle;
	private readonly walked: string[];
	private hops = 0;

	constructor(
		private readonly project: WalkRoot,
		private pending: string[],
		start: { dir: FileHandle; walked: readonly string[] } = {
			dir: project.dir,
			walked: [],
		},
	) {
		this.current = start.dir;
		this.walked = [...start.walked];
	}

	next(): string | undefined {
		return this.pending.shift();
	}

	atEnd(): boolean {
		return this.pending.length === 0;
	}

	relOf(name: string): string {
		return [...this.walked, name].filter((part) => part !== "").join("/");
	}

	/**
	 * The path of a missing folder with the names still to go after it. A
	 * `..` among them could climb out of what was never walked, so it is
	 * refused.
	 */
	relBelow(name: string): string {
		if (this.pending.includes("..")) throw leaves();
		return [...this.walked, name, ...this.pending].join("/");
	}

	/** Step into a folder found by the walk. */
	async down(name: string): Promise<void> {
		this.current = this.project.adopt(await openDir(this.current, name));
		this.walked.push(name);
	}

	/** `..` from a link's target: back to the folder above, never above the project. */
	async up(): Promise<void> {
		if (this.walked.length === 0) throw leaves();
		this.walked.pop();
		this.current = await reopen(this.project, this.walked);
	}

	/**
	 * Put the link's target in front of the names still to go. A relative
	 * target goes on from here; an absolute one must name somewhere inside
	 * the project and goes on from the project's handle.
	 */
	async followLink(name: string): Promise<void> {
		this.hops += 1;
		if (this.hops > MAX_LINK_HOPS) throw invalid();
		const target = await readlink(fdPath(this.current, name)).catch(() => {
			throw invalid();
		});
		if (!isAbsolute(target)) {
			this.pending = [...segments(target), ...this.pending];
			return;
		}
		const inside = relativeInside(await readlink(fdPath(this.project.dir)), target);
		if (inside === null) throw leaves();
		this.walked.length = 0;
		this.current = this.project.dir;
		this.pending = [...segments(inside), ...this.pending];
	}
}

/** Open a folder found by the walk; one swapped for a link since is refused. */
async function openDir(parent: FileHandle, name: string): Promise<FileHandle> {
	try {
		return await openDirAt(parent, name);
	} catch (error) {
		if (errorCode(error) === "ENOENT") throw notFound();
		throw invalid();
	}
}

/** The folder `walked` below the project, opened again from the project's handle. */
async function reopen(
	project: WalkRoot,
	walked: readonly string[],
): Promise<FileHandle> {
	let current = project.dir;
	for (const name of walked) current = project.adopt(await openDir(current, name));
	return current;
}

/**
 * Open a located file to read without following a link and without blocking
 * on a FIFO. Its type, size and link count are then checked on the handle,
 * not the path.
 */
export async function openLocatedFile(target: Located): Promise<FileHandle> {
	try {
		return await open(
			fdPath(target.parent, target.name),
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_NONBLOCK |
				constants.O_NOCTTY,
		);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ELOOP") throw notFound();
		if (code === "ENXIO") throw new AgentFailure("BAD_REQUEST", "not a regular file");
		throw error;
	}
}

/**
 * Remove the folder `name` inside `parent` and everything in it, from
 * handles: a folder swapped for a link mid-way has the link removed, never
 * what it points at. Anything that is not a folder is unlinked.
 */
export async function removeTree(parent: FileHandle, name: string): Promise<void> {
	let dir: FileHandle;
	try {
		dir = await openDirAt(parent, name);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return;
		if (code !== "ENOTDIR") throw error;
		await unlink(fdPath(parent, name)).catch(ignoreMissing);
		return;
	}
	try {
		await emptyDirectory(dir);
	} finally {
		await dir.close();
	}
	await rmdir(fdPath(parent, name)).catch(ignoreMissing);
}

/** Remove everything inside an open folder, leaving the folder itself. */
export async function emptyDirectory(dir: FileHandle): Promise<void> {
	for (const child of await readdir(fdPath(dir))) {
		const info = await lstatAt(dir, child);
		if (info?.isDirectory()) await removeTree(dir, child);
		else if (info) await unlink(fdPath(dir, child)).catch(ignoreMissing);
	}
}

function ignoreMissing(error: unknown): void {
	if (errorCode(error) !== "ENOENT") throw error;
}
