import { expect, type Page } from "@playwright/test";
import { FAKE_AGENT_URL } from "../ports";
import { query } from "./database";
import type { TestStudent } from "./sessions";
import { workspacePath } from "./workspaces";

/** Where a project directory lives inside the workspace (SPEC.md §7.1). */
function projectPath(slug: string): string {
	return `/home/student/projects/${slug}`;
}

export interface TestProject {
	id: string;
	slug: string;
	name: string;
	path: string;
}

/**
 * Create a project the way a student would end up with one: a row in the
 * database and a directory the fake agent reports from `~/projects`.
 */
export async function createProject(
	workspaceId: string,
	options: { name: string; slug?: string; gitInit?: boolean },
): Promise<TestProject> {
	const slug = options.slug ?? slugOf(options.name);
	const path = projectPath(slug);
	const [row] = await query<{ id: string }>(
		`insert into projects (workspace_id, slug, name, path, source)
		 values ($1, $2, $3, $4, 'new') returning id`,
		[workspaceId, slug, options.name, path],
	);
	if (!row) throw new Error("could not create the test project");
	await seedProjectDir(workspaceId, slug, options.gitInit ?? true);
	return { id: row.id, slug, name: options.name, path };
}

/**
 * Seed a directory under one workspace's `~/projects`, with no row. The fake
 * agent keeps a listing per workspace, so tests running side by side do not
 * discover each other's directories.
 */
export async function seedProjectDir(
	workspaceId: string,
	slug: string,
	isGitRepo = true,
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/projects`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ slug, isGitRepo, key: workspaceId }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused to seed ${slug}: ${response.status}`);
	}
}

/**
 * Seed one file inside a seeded project directory, the way a shell or a
 * coding agent would create it. Missing parent directories are created.
 */
export async function seedFile(
	workspaceId: string,
	slug: string,
	path: string,
	content: string | Buffer,
): Promise<void> {
	// Bytes travel as base64, so an image arrives intact.
	const body =
		typeof content === "string"
			? { content }
			: { content: content.toString("base64"), encoding: "base64" };
	const response = await fetch(`${FAKE_AGENT_URL}/__test/files`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, path: `${slug}/${path}`, ...body }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused to seed ${path}: ${response.status}`);
	}
}

/**
 * Open a project whose saved layout already has one file tab, with the file
 * already on disk (SPEC.md §13.1).
 */
export async function openFileTab(
	page: Page,
	student: TestStudent,
	name: string,
	path: string,
	content: string | Buffer,
): Promise<TestProject> {
	const project = await createProject(student.workspaceId, { name });
	await seedFile(student.workspaceId, project.slug, path, content);
	await query("update projects set layout = $2 where id = $1", [
		project.id,
		JSON.stringify({ tabs: [{ id: `file:${path}`, root: { type: "file", path } }] }),
	]);
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByTestId(`file-pane-${path}`)).toBeVisible({ timeout: 15_000 });
	return project;
}

/** Read a seeded file back, to check what a write actually stored. */
export async function readSeededFile(
	workspaceId: string,
	slug: string,
	path: string,
): Promise<string> {
	const query = new URLSearchParams({ key: workspaceId, path: `${slug}/${path}` });
	const response = await fetch(`${FAKE_AGENT_URL}/__test/files?${query}`);
	if (!response.ok) {
		throw new Error(`the fake agent has no ${path}: ${response.status}`);
	}
	return ((await response.json()) as { content: string }).content;
}

/** Remove a directory from the fake agent, as deleting it in a shell would. */
export async function removeProjectDir(
	workspaceId: string,
	slug: string,
): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/projects/${encodeURIComponent(slug)}?key=${workspaceId}`,
		{ method: "DELETE" },
	);
	if (!response.ok) {
		throw new Error(`the fake agent refused to remove ${slug}: ${response.status}`);
	}
}

/**
 * Rename a project directory the way `mv` in the workspace shell does: the
 * same directory under a new name, so its identity is unchanged.
 */
export async function moveProjectDir(
	workspaceId: string,
	from: string,
	to: string,
): Promise<void> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/projects/${encodeURIComponent(from)}/move?key=${workspaceId}`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ to }),
		},
	);
	if (!response.ok) {
		throw new Error(`the fake agent refused to move ${from}: ${response.status}`);
	}
}

/** The directories the fake agent currently has for this workspace. */
export async function projectDirs(workspaceId: string): Promise<string[]> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/projects?key=${workspaceId}`);
	if (!response.ok) {
		throw new Error(`the fake agent refused to list: ${response.status}`);
	}
	return ((await response.json()) as { slugs: string[] }).slugs;
}

/**
 * Seed the Git answers the fake agent gives for one project: the status of
 * the repository and a diff per path (SPEC.md §12.1, §12.6).
 */
export async function seedGit(
	workspaceId: string,
	slug: string,
	answer: { status?: unknown; diffs?: Record<string, unknown> },
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/git`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, slug, ...answer }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the Git seed: ${response.status}`);
	}
}

/** Seed the matches the fake agent answers a search of one project with. */
export async function seedSearch(
	workspaceId: string,
	slug: string,
	matches: unknown[],
	truncated = false,
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/search`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, slug, matches, truncated }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the search seed: ${response.status}`);
	}
}

/** What the last search of one project asked the fake agent for. */
export async function lastSearch(
	workspaceId: string,
	slug: string,
): Promise<{ q: string; hidden: boolean } | null> {
	const query = new URLSearchParams({ key: workspaceId, slug });
	const response = await fetch(`${FAKE_AGENT_URL}/__test/search/last?${query}`);
	if (!response.ok) {
		throw new Error(`the fake agent refused to report: ${response.status}`);
	}
	return (await response.json()) as { q: string; hidden: boolean } | null;
}

/**
 * Seed what the workspace is listening on (BROWSER-HANDLING.md §11.1). The
 * list replaces whatever was there, so passing an empty array is how a test
 * says the application has stopped. `previewReachability` may be left out: it
 * defaults to "reachable", the way an application bound to 0.0.0.0 looks.
 * Pass "unknown" for one bound only to loopback, which makes the API ask the
 * agent for a forward before it issues a grant.
 */
export async function seedListening(
	workspaceId: string,
	services: {
		port: number;
		addresses?: string[];
		protocolHint?: "http" | "https" | "unknown";
		previewReachability?: "reachable" | "forwarded" | "unknown";
		system?: boolean;
		process?: { pid?: number; command?: string; commandLine?: string };
		container?: { id?: string; name?: string };
	}[],
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/listening`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, services }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused the listening seed: ${response.status}`);
	}
}

/**
 * Start a real HTTP and WebSocket application inside the fake agent and
 * report it as listening, so a preview test drives actual traffic. It answers
 * a small HTML page on `GET /` and echoes every WebSocket frame back with an
 * `echo:` prefix. Returns the port it bound.
 */
export async function startPreviewApp(
	workspaceId: string,
	title = "Portikus test app",
	/** Sent as `X-Frame-Options` by the app, for the refused-framing path. */
	frameOptions?: string,
): Promise<number> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/app`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, title, frameOptions }),
	});
	if (!response.ok) {
		throw new Error(`the fake agent refused to start an app: ${response.status}`);
	}
	return ((await response.json()) as { port: number }).port;
}

export async function projectIds(workspaceId: string): Promise<string[]> {
	const rows = await query<{ id: string }>(
		"select id from projects where workspace_id = $1 order by created_at",
		[workspaceId],
	);
	return rows.map((row) => row.id);
}

/** The same rule as `slugify` in packages/contracts, kept local to e2e. */
function slugOf(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63)
		.replace(/-+$/g, "");
}
