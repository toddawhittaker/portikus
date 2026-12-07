import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	type FileHandle,
	mkdir,
	open,
	readdir,
	readlink,
	rename,
	rmdir,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	type AgentProject,
	CloneUrl,
	PROJECT_SLUG_PATTERN,
	projectNameFromRepository,
} from "@portikus/contracts";
import { errorMessage } from "@portikus/observability";
import { emptyDirectory, removeTree } from "./beneath.js";
import { AgentFailure, errorCode, saysNoSpace } from "./errors.js";
import { isDirectory } from "./fs-helpers.js";
import { runGit, STDERR_LIMIT } from "./git-runner.js";
import {
	checkSlug,
	fdPath,
	identityOf,
	type OpenProject,
	openDirAt,
	openProjectsRoot,
	projectsDir,
	slugEntry,
	withProject,
} from "./project-dir.js";
import {
	excludePortikusFiles,
	PORTIKUS_IGNORE_LINES,
	writePortikusReadme,
} from "./project-files.js";

export {
	archiveDir,
	archiveOpenProject,
	archiveSelection,
	checkDownloadSize,
	commonParent,
	outermostPaths,
} from "./project-archive.js";
export { projectsDir };

/** Clones run inside the request, so cap them. */
const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

/** Copying a project tree runs inside the request too, with the same budget. */
const COPY_TIMEOUT_MS = CLONE_TIMEOUT_MS;

/** The prefix every half-finished clone directory carries. */
const TEMPORARY_PREFIX = ".tmp-";

export interface ResolvedProject {
	slug: string;
	path: string;
	exists: boolean;
}

function leavesProjects(): AgentFailure {
	return new AgentFailure("INVALID_SLUG", "project path leaves the projects directory");
}

/**
 * A project's path, for callers that hand it on to another program. The
 * project is opened the way every project operation opens it, from a
 * verified `~/projects` and never through a link, and the path reported is
 * where that directory is now (SPEC.md §7.6, §24.6).
 */
export async function resolveProject(
	slug: string,
	homeDir: string,
): Promise<ResolvedProject> {
	checkSlug(slug);
	const root = await openProjectsRoot(homeDir);
	let entry: Awaited<ReturnType<typeof slugEntry>>;
	let rootPath: string;
	try {
		entry = await slugEntry(root, slug);
		rootPath = await readlink(fdPath(root));
	} finally {
		await root.close();
	}
	if (entry === "link") throw leavesProjects();
	if (entry !== "directory") {
		return { slug, path: join(rootPath, slug), exists: entry === "other" };
	}
	return withProject(homeDir, slug, async (project) => ({
		slug,
		path: await readlink(fdPath(project.dir)),
		exists: true,
	}));
}

async function isGitRepo(dir: FileHandle): Promise<boolean> {
	return isDirectory(fdPath(dir, ".git"));
}

/** Every directory directly under `~/projects` whose name is a valid slug. */
export async function listProjects(homeDir: string): Promise<AgentProject[]> {
	const root = await openProjectsRoot(homeDir);
	const projects: AgentProject[] = [];
	try {
		for (const entry of await readdir(fdPath(root), { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			if (!PROJECT_SLUG_PATTERN.test(entry.name)) continue;
			let dir: FileHandle;
			try {
				dir = await openDirAt(root, entry.name);
			} catch {
				// Gone or replaced since the listing: left out.
				continue;
			}
			try {
				projects.push({
					slug: entry.name,
					isGitRepo: await isGitRepo(dir),
					directoryId: identityOf(await dir.stat()),
				});
			} finally {
				await dir.close();
			}
		}
	} finally {
		await root.close();
	}
	projects.sort((a, b) => a.slug.localeCompare(b.slug));
	return projects;
}

/**
 * Remove half-finished clone directories left behind by a workspace that
 * stopped mid-clone. Called once at startup, when nothing else is running.
 */
export async function removeStaleTemporaries(homeDir: string): Promise<string[]> {
	const root = await openProjectsRoot(homeDir);
	const removed: string[] = [];
	try {
		for (const entry of await readdir(fdPath(root), { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith(TEMPORARY_PREFIX)) continue;
			await removeTree(root, entry.name);
			removed.push(entry.name);
		}
	} finally {
		await root.close();
	}
	return removed;
}

export async function getProject(slug: string, homeDir: string): Promise<AgentProject> {
	return withProject(homeDir, slug, async (project) => ({
		slug,
		isGitRepo: await isGitRepo(project.dir),
		directoryId: project.id,
	}));
}

/** Clone and init print little; past this the child is killed. */
const GIT_OUTPUT_LIMIT = 8 * 1024 * 1024;

/** Run git through runGit, which never prompts for credentials (SPEC.md §24.6). */
async function git(args: string[], cwd: string, timeout?: number): Promise<void> {
	const result = await runGit(args, cwd, GIT_OUTPUT_LIMIT, timeout);
	if (result.ok) return;
	const reason = result.timedOut
		? "git timed out"
		: result.overflow
			? "git printed too much output"
			: `git exited with status ${result.exitCode}`;
	// A clone or template on a full disk must say so (SPEC.md §27).
	if (saysNoSpace(result.stderr)) {
		throw new AgentFailure("STORAGE_FULL", "no space left in the home folder");
	}
	throw new AgentFailure(
		"GIT_FAILED",
		result.stderr.slice(-STDERR_LIMIT).trim() || reason,
	);
}

/**
 * The .gitignore a project gets when Portikus initializes Git for it
 * (SPEC.md 7.2). It is written untracked; the platform never commits
 * (SPEC.md 12.5). Kept short and general so a student can edit it.
 */
const DEFAULT_GITIGNORE = `# Secrets and environment files
.env
.env.*
!.env.example
*.pem
*.key

# Node
node_modules/
dist/
build/
.next/
.cache/
*.log
npm-debug.log*
pnpm-debug.log*
.pnpm-store/

# Python
__pycache__/
*.py[cod]
.venv/
venv/
env/
.pytest_cache/
.mypy_cache/
.ruff_cache/
*.egg-info/
.ipynb_checkpoints/

# Databases and local data
*.sqlite
*.sqlite3
*.db
*.db-journal

# Editors and operating systems
.vscode/
.idea/
*.swp
.DS_Store
Thumbs.db

# Coverage and test output
coverage/
.nyc_output/
htmlcov/

# Local Docker overrides
docker-compose.override.yml

# Portikus working files; checks.json and README.md belong to the project
${PORTIKUS_IGNORE_LINES.join("\n")}
`;

/**
 * Write the default .gitignore, unless the project already has one. Then
 * the Portikus ignore lines go to .git/info/exclude instead, so the
 * project's own file is never edited.
 */
async function writeDefaultGitignore(path: string): Promise<void> {
	const file = join(path, ".gitignore");
	try {
		await access(file);
	} catch {
		await writeFile(file, DEFAULT_GITIGNORE);
		return;
	}
	await excludePortikusFiles(path);
}

/** Start a repository on main, never master. No commit is made. */
async function gitInit(path: string): Promise<void> {
	await git(["init", "--initial-branch=main"], path);
}

/** The largest file read to find a cloned repository's name. */
const NAME_FILE_LIMIT = 64 * 1024;

/** A regular file's text, or undefined; symlinks are never followed. */
async function readSmallFile(
	dir: FileHandle,
	name: string,
): Promise<string | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(
			fdPath(dir, name),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		return undefined;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > NAME_FILE_LIMIT) return undefined;
		return await handle.readFile("utf8");
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

/** The name a freshly cloned repository gives itself. */
async function suggestName(dir: FileHandle): Promise<string | undefined> {
	const readme = (await readdir(fdPath(dir))).find((name) =>
		/^readme(\.(md|markdown))?$/i.test(name),
	);
	return projectNameFromRepository({
		readme: readme === undefined ? undefined : await readSmallFile(dir, readme),
		packageJson: await readSmallFile(dir, "package.json"),
		pyproject: await readSmallFile(dir, "pyproject.toml"),
	});
}

export interface CreateProjectInput {
	slug: string;
	source: "new" | "clone" | "template";
	url?: string;
	gitInit: boolean;
}

function existsError(): AgentFailure {
	return new AgentFailure("PROJECT_EXISTS", "a project with that name already exists");
}

/** Refuse a slug that is taken in the open projects root. */
async function checkFree(root: FileHandle, slug: string): Promise<void> {
	checkSlug(slug);
	const entry = await slugEntry(root, slug);
	if (entry === "link") throw leavesProjects();
	if (entry !== "missing") throw existsError();
}

function temporaryName(): string {
	return `${TEMPORARY_PREFIX}${randomBytes(8).toString("hex")}`;
}

/** Create a project directory (SPEC.md §7.2). Never makes a commit (§12.5). */
export async function createProject(
	input: CreateProjectInput,
	homeDir: string,
): Promise<AgentProject> {
	checkSlug(input.slug);
	const root = await openProjectsRoot(homeDir);
	try {
		await checkFree(root, input.slug);
		if (input.source === "new") {
			await createEmpty(root, input);
			return { slug: input.slug, isGitRepo: input.gitInit };
		}
		return await cloneInto(root, input);
	} finally {
		await root.close();
	}
}

async function createEmpty(root: FileHandle, input: CreateProjectInput): Promise<void> {
	try {
		await mkdir(fdPath(root, input.slug));
	} catch (error) {
		if (errorCode(error) === "EEXIST") throw existsError();
		throw error;
	}
	const dir = await openDirAt(root, input.slug);
	try {
		if (input.gitInit) {
			await gitInit(fdPath(dir));
			await writeDefaultGitignore(fdPath(dir));
		}
		await writePortikusReadme(fdPath(dir));
	} finally {
		await dir.close();
	}
}

/**
 * Clone into a temporary folder of the open projects root, finish it there,
 * and rename it into place whole. git runs in the root's handle, so the
 * clone lands there even if the path to it changes.
 */
async function cloneInto(
	root: FileHandle,
	input: CreateProjectInput,
): Promise<AgentProject> {
	// Defence in depth: the API validates the URL too.
	if (!input.url || !CloneUrl.safeParse(input.url).success) {
		throw new AgentFailure("INVALID_URL", "unsupported clone URL");
	}
	const temporary = temporaryName();
	let suggestedName: string | undefined;
	try {
		await git(["clone", "--", input.url, temporary], fdPath(root), CLONE_TIMEOUT_MS);
		const dir = await openDirAt(root, temporary);
		try {
			if (input.source === "template") {
				// A template becomes a fresh project with no upstream history.
				await removeTree(dir, ".git");
				await gitInit(fdPath(dir));
				// A template that ships its own .gitignore keeps it.
				await writeDefaultGitignore(fdPath(dir));
				await writePortikusReadme(fdPath(dir));
			} else {
				// A clone's tracked files are the student's; only .git/info changes.
				await excludePortikusFiles(fdPath(dir));
				suggestedName = await suggestName(dir);
			}
		} finally {
			await dir.close();
		}
		await rename(fdPath(root, temporary), fdPath(root, input.slug));
	} catch (error) {
		await removeTree(root, temporary);
		throw error;
	}
	return {
		slug: input.slug,
		isGitRepo: true,
		...(suggestedName === undefined ? {} : { suggestedName }),
	};
}

/**
 * Remove a project directory for good (SPEC.md §7.3). A slug that is itself
 * a symlink has only the link removed, so the target is never followed and
 * never deleted; a directory is emptied from its own handle before it is
 * removed (SPEC.md §24.6, §24.11).
 */
export async function deleteProject(slug: string, homeDir: string): Promise<void> {
	checkSlug(slug);
	const root = await openProjectsRoot(homeDir);
	try {
		if ((await slugEntry(root, slug)) === "link") {
			await unlink(fdPath(root, slug));
			return;
		}
	} finally {
		await root.close();
	}
	await withProject(homeDir, slug, async (project) => {
		await emptyDirectory(project.dir);
		await rmdir(fdPath(project.root, slug));
	});
}

export async function renameProject(
	slug: string,
	to: string,
	homeDir: string,
): Promise<AgentProject> {
	return withProject(homeDir, slug, async (project) => {
		await checkFree(project.root, to);
		await rename(fdPath(project.root, slug), fdPath(project.root, to));
		return { slug: to, isGitRepo: await isGitRepo(project.dir) };
	});
}

export async function duplicateProject(
	slug: string,
	to: string,
	homeDir: string,
): Promise<AgentProject> {
	return withProject(homeDir, slug, async (project) => {
		await checkFree(project.root, to);
		// Copy beside the target and rename when whole, so a listing during a
		// long copy never finds a half-copied project under its final name.
		const temporary = temporaryName();
		try {
			await copyProject(project, temporary);
			await rename(fdPath(project.root, temporary), fdPath(project.root, to));
		} catch (error) {
			await removeTree(project.root, temporary);
			const message = errorMessage(error);
			if (saysNoSpace(message)) {
				throw new AgentFailure("STORAGE_FULL", "no space left in the home folder");
			}
			throw new AgentFailure(
				"GIT_FAILED",
				`could not duplicate the project: ${message}`,
			);
		}
		const copy = await openDirAt(project.root, to);
		try {
			return { slug: to, isGitRepo: await isGitRepo(copy) };
		} finally {
			await copy.close();
		}
	});
}

/** cp's own messages are short; past this they are cut. */
const COPY_OUTPUT_LIMIT = 64 * 1024;

/**
 * Copy the open project to `temporary` in the projects root. cp runs inside
 * the project's handle and writes through the root's handle, passed as its
 * fd 3, so neither end is found again by a path. --no-dereference keeps
 * symlinks as symlinks, so a link pointing outside the project is copied,
 * never followed (SPEC.md §24.6).
 */
function copyProject(project: OpenProject, temporary: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"cp",
			["-a", "--no-dereference", "-T", "--", ".", `/proc/self/fd/3/${temporary}`],
			{
				cwd: fdPath(project.dir),
				stdio: ["ignore", "ignore", "pipe", project.root.fd],
				timeout: COPY_TIMEOUT_MS,
			},
		);
		let stderr = "";
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-COPY_OUTPUT_LIMIT);
		});
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(stderr.trim() || `cp exited with ${code ?? signal}`));
		});
	});
}

/** Initialize Git on an existing project; a repository already there is a no-op. */
export async function gitInitProject(
	slug: string,
	homeDir: string,
): Promise<AgentProject> {
	return withProject(homeDir, slug, async (project) => {
		if (!(await isGitRepo(project.dir))) {
			await gitInit(fdPath(project.dir));
			await writeDefaultGitignore(fdPath(project.dir));
		}
		return { slug, isGitRepo: true };
	});
}
