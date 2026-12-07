import { displayNameFromDirectory } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import { AgentCallError, type AgentClient } from "../agent-client.js";
import { lockedProjectRoom, MAX_PROJECT_ROWS } from "./project-budget.js";
import { type ProjectRow, projectPath } from "./project-scope.js";

/**
 * What a project listing reads: the agent's directories, the rows to show,
 * and the discovered rows it adds within the workspace's budget (SPEC.md
 * §7.6, §24.2).
 */

/** One directory under `~/projects`, as the agent reported it. */
export interface AgentDirectory {
	isGitRepo: boolean;
	directoryId: string | null;
}

/**
 * Most directories one listing will adopt as projects. The agent's listing is
 * untrusted input, so a workspace with thousands of directories must not turn
 * one page load into thousands of inserts (SPEC.md §24.6).
 */
const MAX_DISCOVERED_PROJECTS = 200;

/** Rows one listing query reads at a time (SPEC.md §24.2). */
const LIST_PAGE = 100;

/**
 * The workspace's rows in one state, oldest first, read a page at a time and
 * never more than the project budget, so a listing's work stays bounded even
 * for a workspace that held more rows before the budget existed. One row past
 * the budget is read only to tell whether any were left out.
 */
export async function rowsInState(
	db: Kysely<Database>,
	workspaceId: string,
	state: ProjectRow["state"],
): Promise<{ rows: ProjectRow[]; truncated: boolean }> {
	const rows: ProjectRow[] = [];
	for (;;) {
		const want = Math.min(LIST_PAGE, MAX_PROJECT_ROWS + 1 - rows.length);
		const page = await db
			.selectFrom("projects")
			.selectAll()
			.where("workspace_id", "=", workspaceId)
			.where("state", "=", state)
			.orderBy("created_at")
			.orderBy("id")
			.offset(rows.length)
			.limit(want)
			.execute();
		rows.push(...page);
		if (rows.length > MAX_PROJECT_ROWS) {
			return { rows: rows.slice(0, MAX_PROJECT_ROWS), truncated: true };
		}
		if (page.length < want) return { rows, truncated: false };
	}
}

/**
 * Whether a stored identity names the live directory whose identity is
 * `live` (SPEC.md §7.6). A row stored before the identity carried the
 * directory's creation time holds the inode alone, which matches a live
 * identity with that inode until the next listing rewrites it.
 */
export function sameDirectory(stored: string, live: string): boolean {
	return stored === live || isLegacyIdentityOf(stored, live);
}

/** Whether `stored` is the inode-only form of the live identity `live`. */
export function isLegacyIdentityOf(stored: string, live: string): boolean {
	return !stored.includes(":") && live.startsWith(`${stored}:`);
}

/**
 * Whether the directory at a row's slug is the row's own. One that carries
 * another identity is a replacement, not this project, so the row reads as
 * missing (SPEC.md §7.6). A row or directory with no identity yet counts as
 * its own, as before identities were recorded.
 */
export function holdsOwnDirectory(
	row: Pick<ProjectRow, "slug" | "directory_id">,
	directories: Map<string, AgentDirectory>,
): boolean {
	const here = directories.get(row.slug);
	if (!here) return false;
	return (
		row.directory_id === null ||
		here.directoryId === null ||
		sameDirectory(row.directory_id, here.directoryId)
	);
}

/**
 * The listed slugs whose directory is the own directory of the row that
 * names it, or that no row names yet.
 */
export async function ownedSlugs(
	db: Kysely<Database>,
	workspaceId: string,
	directories: Map<string, AgentDirectory>,
): Promise<string[]> {
	const slugs = [...directories.keys()];
	if (slugs.length === 0) return [];
	const rows = await db
		.selectFrom("projects")
		.select(["slug", "directory_id"])
		.where("workspace_id", "=", workspaceId)
		.where("slug", "in", slugs)
		.where("directory_id", "is not", null)
		.execute();
	const replaced = new Set(
		rows.filter((row) => !holdsOwnDirectory(row, directories)).map((row) => row.slug),
	);
	return slugs.filter((slug) => !replaced.has(slug));
}

/**
 * The directories under `~/projects` by slug, at most
 * `MAX_DISCOVERED_PROJECTS` of them, or null when the agent did not answer.
 */
export async function listDirectories(
	agent: AgentClient,
	log: FastifyBaseLogger,
	workspaceId: string,
): Promise<{ directories: Map<string, AgentDirectory> | null; truncated: boolean }> {
	let truncated = false;
	try {
		const listed = await agent.listProjects();
		let entries = [...listed.projects].sort((a, b) => a.slug.localeCompare(b.slug));
		if (entries.length > MAX_DISCOVERED_PROJECTS) {
			log.warn({ workspaceId, count: entries.length }, "project listing truncated");
			entries = entries.slice(0, MAX_DISCOVERED_PROJECTS);
			truncated = true;
		}
		const directories = new Map(
			entries.map((p) => [
				p.slug,
				{ isGitRepo: p.isGitRepo, directoryId: p.directoryId ?? null },
			]),
		);
		return { directories, truncated };
	} catch (error) {
		// A workspace whose agent is down still has projects to show; any other
		// failure is a bug and must surface.
		if (!(error instanceof AgentCallError)) throw error;
		log.warn({ workspaceId, code: error.code }, "agent project listing failed");
		return { directories: null, truncated };
	}
}

/**
 * Anything Git-enabled under ~/projects is a project (ADR 0010, Discovery).
 * A replacement directory at a slug a row still holds is not discovered
 * while that row keeps the slug: the slug is unique, and the old row must
 * not adopt it (SPEC.md §7.6).
 * The pane polls every ten seconds, so this reads first and writes only when
 * a directory is genuinely new (rows of any state count as known). New rows
 * fit within the workspace's project budget, checked under its lock; past
 * it, discovery adds nothing and the listing still answers (SPEC.md §24.2).
 * Returns how many directories the budget left out.
 */
export async function discoverProjects(
	db: Kysely<Database>,
	workspaceId: string,
	directories: Map<string, AgentDirectory>,
): Promise<number> {
	const repos = [...directories]
		.filter(([, dir]) => dir.isGitRepo)
		.map(([slug]) => slug);
	if (repos.length === 0) return 0;
	const known = await db
		.selectFrom("projects")
		.select("slug")
		.where("workspace_id", "=", workspaceId)
		.where("slug", "in", repos)
		.execute();
	const knownSlugs = new Set(known.map((row) => row.slug));
	const discovered = [...directories]
		.filter(([slug, dir]) => dir.isGitRepo && !knownSlugs.has(slug))
		.map(([slug, dir]) => ({
			workspace_id: workspaceId,
			slug,
			// The folder name, read as a title, so a discovered project and
			// one whose folder was renamed are named the same way.
			name: displayNameFromDirectory(slug),
			path: projectPath(slug),
			source: "discovered",
			directory_id: dir.directoryId,
		}));
	if (discovered.length === 0) return 0;
	return await db.transaction().execute(async (trx) => {
		const room = await lockedProjectRoom(trx, workspaceId);
		const fits = discovered.slice(0, Math.max(room, 0));
		// It ignores every conflict, so neither a racing listing nor a
		// directory whose identity some row already holds can turn a page
		// load into a failure.
		if (fits.length > 0) {
			await trx
				.insertInto("projects")
				.values(fits)
				.onConflict((oc) => oc.doNothing())
				.execute();
		}
		return discovered.length - fits.length;
	});
}
