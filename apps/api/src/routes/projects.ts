import { requireUser } from "@portikus/auth";
import {
	CreateProjectRequest,
	type CurrentProjectOperation,
	DuplicateProjectRequest,
	displayNameFromDirectory,
	type ProjectList,
	ProjectState,
	type ProjectTemplateList,
	slugify,
	UpdateProjectRequest,
} from "@portikus/contracts";
import { type Database, isUniqueViolation, recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import { z } from "zod";
import { AgentCallError, type AgentClient } from "../agent-client.js";
import type { ServerDeps } from "../deps.js";
import { ProjectParam, parseOr400, sendError } from "../http.js";
import {
	closeEndedLiveHelp,
	type EndedLiveHelp,
	endProjectLiveHelp,
} from "../live-help/sessions.js";
import type { BridgeForwards } from "../preview/bridge.js";
import type { UserLimit } from "../rate-limit.js";
import {
	claimableSlug,
	createProject,
	isSlowCreate,
	planProject,
	replyWithBackgroundCreate,
} from "../workspaces/create-project.js";
import {
	claimOperation,
	currentOperation,
	runningOperation,
} from "../workspaces/long-operation.js";
import {
	lockedProjectRoom,
	markMissing,
	projectRoom,
	pruneMissing,
	sendProjectLimit,
} from "../workspaces/project-budget.js";
import {
	type AgentDirectory,
	discoverProjects,
	holdsOwnDirectory,
	isLegacyIdentityOf,
	listDirectories,
	ownedSlugs,
	rowsInState,
	sameDirectory,
} from "../workspaces/project-discovery.js";
import {
	ownedProject as ownedProjectRow,
	ownedScope,
	type ProjectRow,
	projectPath,
	requireAgent,
	type Scope,
	sendAgentError,
	toProject,
} from "../workspaces/project-scope.js";
import { sharedUntil, stopShare } from "../workspaces/project-share.js";
import { makeRecoveryPoint } from "../workspaces/recovery-points.js";
import type { WorkspaceHub } from "../workspaces/workspace-hub.js";
import { registerProjectChatSettingsRoutes } from "./project-chat-settings.js";
import { registerProjectDeleteRoute } from "./project-delete.js";
import { registerProjectDownloadRoute } from "./project-download.js";
import { registerProjectLayoutRoutes } from "./project-layout.js";
import { registerProjectStarterRoute } from "./project-starter.js";

const ListQuery = z.object({ state: ProjectState.default("active") });

function rowsOf(db: Kysely<Database>, workspaceId: string) {
	return db
		.selectFrom("projects")
		.selectAll()
		.where("workspace_id", "=", workspaceId)
		.orderBy("created_at");
}

/**
 * Fill in a row's blank directory identity, or replace the inode-only form
 * `from` it was stored in. False when another row of the workspace already
 * holds it, which only one row may; leaving this row as it was is right,
 * since no caller should fail over a directory the agent reported oddly.
 */
async function recordDirectoryId(
	db: Kysely<Database>,
	rowId: string,
	directoryId: string,
	from: string | null = null,
): Promise<boolean> {
	try {
		await db
			.updateTable("projects")
			.set({ directory_id: directoryId })
			.where("id", "=", rowId)
			.where("directory_id", from === null ? "is" : "=", from)
			.execute();
		return true;
	} catch (error) {
		if (!isUniqueViolation(error)) throw error;
		return false;
	}
}

/**
 * Follow projects whose directory was renamed in the shell.
 *
 * The marker is the directory's inode and creation time, which `mv` keeps
 * and which the agent reports as `directoryId`. It was chosen over the
 * alternatives because it needs nothing written into the student's project,
 * it works for a plain folder as well as a repository, and it cannot be
 * confused between two clones of the same remote. A copy, or a restore from
 * a recovery archive, gets a new identity and is honestly a new project.
 *
 * Two passes, both cheap and idempotent, run before discovery on every
 * listing: first record the id of every directory a row already names, then
 * move any row whose directory is gone to the directory carrying its id.
 */
async function relocateMovedProjects(
	db: Kysely<Database>,
	workspaceId: string,
	directories: Map<string, AgentDirectory>,
): Promise<{ id: string; slug: string }[]> {
	// Every query names only rows the listing's directories point at, so the
	// work is bounded by the listing, not by the rows the workspace holds.
	const slugs = [...directories.keys()];
	if (slugs.length === 0) return [];
	const rowsHere = await rowsOf(db, workspaceId).where("slug", "in", slugs).execute();

	// Pass one: learn the id of each directory a row still names. A blank is
	// filled in, and an inode-only id of that directory is rewritten in full;
	// a row that carries a different id means two rows disagree about one
	// directory, which pass two sorts out.
	for (const row of rowsHere) {
		const here = directories.get(row.slug);
		if (!here?.directoryId) continue;
		if (row.directory_id === null) {
			await recordDirectoryId(db, row.id, here.directoryId);
		} else if (isLegacyIdentityOf(row.directory_id, here.directoryId)) {
			await recordDirectoryId(db, row.id, here.directoryId, row.directory_id);
		}
	}

	// Pass two: a row whose directory is gone follows its id to the new slug.
	// A row still holding an inode-only id is found by that inode.
	const claimed = new Set(rowsHere.map((row) => row.slug));
	const byDirectoryId = new Map<string, { slug: string; directoryId: string }>();
	for (const [slug, dir] of directories) {
		if (!dir.directoryId || claimed.has(slug)) continue;
		const target = { slug, directoryId: dir.directoryId };
		byDirectoryId.set(dir.directoryId, target);
		const inode = dir.directoryId.split(":")[0] as string;
		if (inode !== dir.directoryId) byDirectoryId.set(inode, target);
	}
	if (byDirectoryId.size === 0) return [];
	const candidates = await rowsOf(db, workspaceId)
		.where("directory_id", "in", [...byDirectoryId.keys()])
		.execute();

	const moved: { id: string; slug: string }[] = [];
	const taken = new Set<string>();
	for (const row of candidates) {
		if (row.directory_id === null) continue;
		// A directory still under the row's slug only counts as the row's own
		// when it carries the same identity. `mv foo bar` followed by a new
		// repository at `foo` leaves a stranger there, and the row must follow
		// its own directory to `bar` rather than adopt the newcomer.
		const here = directories.get(row.slug);
		if (
			here &&
			(here.directoryId === null || sameDirectory(row.directory_id, here.directoryId))
		) {
			continue;
		}
		const target = byDirectoryId.get(row.directory_id);
		if (target === undefined || taken.has(target.slug)) continue;
		taken.add(target.slug);
		await moveProjectRow(db, row, target.slug);
		if (row.directory_id !== target.directoryId) {
			await recordDirectoryId(db, row.id, target.directoryId, row.directory_id);
		}
		moved.push({ id: row.id, slug: target.slug });
	}
	return moved;
}

/**
 * Point a project row at a directory that has a new name, and bring its
 * terminals' working directories along (SPEC.md §7.1, "Rename"). The display
 * name follows the new folder, because the folder is the project:
 * renaming the folder is how a student renames the project from a
 * shell, so the pane must not keep showing the old title.
 */
async function moveProjectRow(
	db: Kysely<Database>,
	row: ProjectRow,
	slug: string,
): Promise<void> {
	const oldPath = row.path;
	const newPath = projectPath(slug);
	const name = displayNameFromDirectory(slug);
	await db.transaction().execute(async (trx) => {
		await trx
			.updateTable("projects")
			.set({ slug, name, path: newPath })
			.where("id", "=", row.id)
			.execute();
		await moveTerminalCwds(trx, row.id, oldPath, newPath);
	});
}

/**
 * Point each terminal of a project whose working directory is under
 * `oldPath` at the same place under `newPath`.
 */
async function moveTerminalCwds(
	trx: Kysely<Database>,
	projectId: string,
	oldPath: string,
	newPath: string,
): Promise<void> {
	const terminals = await trx
		.selectFrom("terminals")
		.selectAll()
		.where("project_id", "=", projectId)
		.execute();
	for (const terminal of terminals) {
		if (terminal.cwd !== oldPath && !terminal.cwd.startsWith(`${oldPath}/`)) continue;
		await trx
			.updateTable("terminals")
			.set({ cwd: newPath + terminal.cwd.slice(oldPath.length) })
			.where("id", "=", terminal.id)
			.execute();
	}
}

/**
 * Insert the row a duplicate will fill, under the workspace's budget lock:
 * "limit" when the budget is spent, "taken" when a row already holds the
 * slug (SPEC.md §7.6, §24.2).
 */
async function reserveProjectRow(
	db: Kysely<Database>,
	workspaceId: string,
	slug: string,
	name: string,
): Promise<ProjectRow | "limit" | "taken"> {
	return await db.transaction().execute(async (trx) => {
		if ((await lockedProjectRoom(trx, workspaceId)) <= 0) return "limit";
		const row = await trx
			.insertInto("projects")
			.values({
				workspace_id: workspaceId,
				slug,
				name,
				path: projectPath(slug),
				source: "new",
			})
			.onConflict((oc) => oc.columns(["workspace_id", "slug"]).doNothing())
			.returningAll()
			.executeTakeFirst();
		return row ?? "taken";
	});
}

/**
 * Project management (SPEC.md §7, §26). The database row is the record; the
 * directory under `~/projects` belongs to the workspace agent, which the API
 * drives with the per-workspace bearer token (ADR 0009).
 */
export function registerProjectRoutes(
	app: FastifyInstance,
	{
		db,
		config,
		workspaceHub,
		bridge,
	}: ServerDeps & { workspaceHub: WorkspaceHub; bridge: BridgeForwards },
	/** Shared with the files routes (ADR 0034 ruling 16). */
	allowWrite: UserLimit,
): void {
	async function limitWrites(request: FastifyRequest, reply: FastifyReply) {
		if (!(await allowWrite(request, reply))) return reply;
	}

	/** Every project route resolves its workspace through the one owner check. */
	function owned(request: FastifyRequest, reply: FastifyReply) {
		return ownedScope(db, config, request, reply);
	}

	/** The project row of this workspace, or null after answering 404. */
	function ownedProject(workspaceId: string, projectId: string, reply: FastifyReply) {
		return ownedProjectRow(db, workspaceId, projectId, reply);
	}

	// Rows reconciled with what the agent sees.
	app.get("/workspaces/:id/projects", async (request, reply) => {
		const scope = await owned(request, reply);
		if (!scope) return;
		const query = parseOr400(ListQuery, request.query ?? {}, reply);
		if (!query) return reply;

		const { directories, truncated } = scope.agent
			? await listDirectories(scope.agent, request.log, scope.workspaceId)
			: { directories: null, truncated: false };

		if (directories && query.state === "active") {
			// A project the student renamed with `mv` follows its directory to the
			// new slug, keeping its id, tabs and layout.
			const relocated = await relocateMovedProjects(db, scope.workspaceId, directories);
			for (const move of relocated) {
				request.log.info(
					{ workspaceId: scope.workspaceId, projectId: move.id, to: move.slug },
					"project followed its directory",
				);
			}
			// Archiving does not remove the row, so an archived slug is never
			// re-added; that also means an archived listing discovers nothing.
			const overBudget = await discoverProjects(db, scope.workspaceId, directories);
			if (overBudget > 0) {
				request.log.warn(
					{ workspaceId: scope.workspaceId, count: overBudget },
					"project budget reached; directories not added",
				);
			}
			await markMissing(
				db,
				scope.workspaceId,
				await ownedSlugs(db, scope.workspaceId, directories),
				!truncated,
			);
			// A cut listing cannot show that a row's directory is still there,
			// so nothing is removed on its word.
			const pruned = truncated ? 0 : await pruneMissing(db, scope.workspaceId);
			if (pruned > 0) {
				request.log.info(
					{ workspaceId: scope.workspaceId, count: pruned },
					"long-missing discovered projects removed",
				);
			}
		}

		const { rows, truncated: rowsTruncated } = await rowsInState(
			db,
			scope.workspaceId,
			query.state,
		);
		if (rowsTruncated) {
			request.log.warn({ workspaceId: scope.workspaceId }, "project rows truncated");
		}

		request.log.debug(
			{
				workspaceId: scope.workspaceId,
				rows: rows.length,
				discovered: directories ? directories.size : 0,
				missing: directories
					? rows.filter((row) => !holdsOwnDirectory(row, directories)).length
					: 0,
				truncated,
			},
			"project listing",
		);

		// The pane's "Shared" tag reads this, not one share request per row.
		const shares = await sharedUntil(
			db,
			rows.map((row) => row.id),
		);
		const listed = (row: ProjectRow) => {
			// Past a cut listing's end the directory is unknown, not missing.
			if (!directories || (truncated && !directories.has(row.slug))) {
				return toProject(row, null, null);
			}
			const own = holdsOwnDirectory(row, directories);
			return toProject(
				row,
				own && (directories.get(row.slug)?.isGitRepo ?? false),
				!own,
			);
		};
		const body: ProjectList = {
			projects: rows.map((row) => ({
				...listed(row),
				sharedUntil: shares.get(row.id) ?? null,
			})),
		};
		return body;
	});

	// Registered before /:pid so "templates" is not read as a project id.
	app.get("/workspaces/:id/projects/templates", async (request, reply) => {
		const scope = await owned(request, reply);
		if (!scope) return;
		const body: ProjectTemplateList = { templates: config.projectTemplates };
		return body;
	});

	// Before /:pid too, for the same reason.
	registerProjectStarterRoute(app, db, config, limitWrites);

	// SPEC.md §7.2.
	app.post(
		"/workspaces/:id/projects",
		{ preHandler: limitWrites },
		async (request, reply) => {
			const scope = await owned(request, reply);
			if (!scope) return;
			const body = parseOr400(CreateProjectRequest, request.body ?? {}, reply);
			if (!body) return reply;
			if (!isSlowCreate(body)) {
				const created = await createProject(db, config, scope, reply, body);
				if (!created) return;
				return reply.status(201).send(toProject(created.row, created.isGitRepo, false));
			}
			// A clone or template copy can outlast a proxy's response timeout,
			// so it is answered at once and finished in the background.
			const plan = await planProject(db, config, scope, reply, body);
			if (!plan) return;
			// Only a true retry joins (SPEC.md §7.3): a request that differs in
			// any field that changes the project is a different request.
			const from = body.source === "template" ? body.template : plan.url;
			const key = JSON.stringify([
				"create",
				body.source,
				from,
				plan.slug,
				body.name,
				body.gitInit,
				body.nameFromRepository ?? false,
			]);
			return replyWithBackgroundCreate(db, request, reply, scope, plan, key);
		},
	);

	// The workspace's current or most recent slow project request, so a
	// browser that reloads mid-way finds it again.
	app.get("/workspaces/:id/project-operation", async (request, reply) => {
		const scope = await owned(request, reply);
		if (!scope) return;
		const body: CurrentProjectOperation = {
			operation: currentOperation(scope.workspaceId),
		};
		return reply.header("cache-control", "no-store").send(body);
	});

	/**
	 * Moves a project's folder to `slug`. False after answering a refusal.
	 */
	async function moveFolder(
		scope: Scope,
		row: ProjectRow,
		slug: string,
		reply: FastifyReply,
	): Promise<boolean> {
		const agent = requireAgent(scope, reply);
		if (!agent) return false;
		// Record the folder's identity before moving it, so a crash between
		// the move and the row update is healed by the next listing instead
		// of the moved folder being discovered as a new project.
		let directoryId = row.directory_id;
		if (directoryId === null) {
			try {
				const listed = await agent.listProjects();
				const here = listed.projects.find((p) => p.slug === row.slug);
				if (
					here?.directoryId &&
					(await recordDirectoryId(db, row.id, here.directoryId))
				) {
					directoryId = here.directoryId;
				}
			} catch (error) {
				sendAgentError(reply, error);
				return false;
			}
		}
		try {
			await agent.forDirectory(directoryId).renameProject(row.slug, slug);
		} catch (error) {
			sendAgentError(reply, error);
			return false;
		}
		return true;
	}

	/**
	 * Renames a project's folder and row, moving its terminals' working
	 * directories along. Null after answering a refusal.
	 */
	async function renameProject(
		scope: Scope,
		row: ProjectRow,
		name: string,
		reply: FastifyReply,
	): Promise<ProjectRow | null> {
		const slug = await claimableSlug(db, scope.workspaceId, name, reply, row.slug);
		if (slug === null) return null;
		if (slug !== row.slug && !(await moveFolder(scope, row, slug, reply))) return null;

		const oldPath = row.path;
		const newPath = projectPath(slug);
		return await db.transaction().execute(async (trx) => {
			const updated = await trx
				.updateTable("projects")
				.set({ slug, name, path: newPath })
				.where("id", "=", row.id)
				.returningAll()
				.executeTakeFirstOrThrow();
			// A terminal's cwd is a path under the project that just moved.
			await moveTerminalCwds(trx, row.id, oldPath, newPath);
			return updated;
		});
	}

	/**
	 * Best effort: archive leaves the directory in place, so a failed
	 * point must not block it (SPEC.md §7.3, §15.6).
	 */
	async function recoveryPointBeforeArchive(
		request: FastifyRequest,
		workspaceId: string,
		agent: AgentClient,
		project: ProjectRow,
		userId: string,
	): Promise<void> {
		try {
			await makeRecoveryPoint(db, config, agent, {
				workspaceId,
				project,
				reason: "before-archive",
				createdBy: userId,
			});
		} catch (error) {
			request.log.warn(
				{
					workspaceId,
					projectId: project.id,
					code: error instanceof AgentCallError ? error.code : "INTERNAL",
				},
				"before-archive recovery point failed",
			);
		}
	}

	/** Archive or unarchive a project, with its audit row (SPEC.md §7.3). */
	async function changeState(
		request: FastifyRequest,
		scope: Scope,
		project: ProjectRow,
		state: ProjectRow["state"],
		userId: string,
	): Promise<ProjectRow> {
		const archiving = state === "archived";
		if (archiving && scope.agent) {
			await recoveryPointBeforeArchive(
				request,
				scope.workspaceId,
				scope.agent,
				project,
				userId,
			);
		}
		const projectId = project.id;
		let endedHelp: EndedLiveHelp | null = null;
		const saved = await db.transaction().execute(async (trx) => {
			const updated = await trx
				.updateTable("projects")
				.set({
					state,
					archived_at: archiving ? new Date().toISOString() : null,
				})
				.where("id", "=", projectId)
				.returningAll()
				.executeTakeFirstOrThrow();
			await recordAudit(trx, {
				actor: `user:${userId}`,
				target: projectId,
				action: archiving ? "project.archived" : "project.unarchived",
				result: "ok",
			});
			// Archiving ends the share for good; unarchiving never reopens it
			// (SPEC.md §5.2, ADR 0057).
			if (archiving) {
				await stopShare(trx, {
					projectId,
					actor: `user:${userId}`,
					reason: "archived",
				});
				endedHelp = await endProjectLiveHelp(trx, {
					projectId,
					actor: `user:${userId}`,
				});
			}
			return updated;
		});
		// Sockets close only once the archive is committed.
		if (endedHelp) await closeEndedLiveHelp(endedHelp, bridge);
		return saved;
	}

	// Rename, archive, or unarchive.
	app.patch(
		"/workspaces/:id/projects/:pid",
		{ preHandler: limitWrites },
		async (request, reply) => {
			const user = requireUser(request);
			const params = parseOr400(ProjectParam, request.params, reply);
			if (!params) return;
			const scope = await owned(request, reply);
			if (!scope) return;
			const body = parseOr400(UpdateProjectRequest, request.body ?? {}, reply);
			if (!body) return reply;
			const row = await ownedProject(scope.workspaceId, params.pid, reply);
			if (!row) return;

			let current = row;

			if (body.name !== undefined && body.name !== current.name) {
				const renamed = await renameProject(scope, current, body.name, reply);
				if (!renamed) return;
				current = renamed;
			}

			if (body.state !== undefined && body.state !== current.state) {
				current = await changeState(request, scope, current, body.state, user.id);
			}

			return toProject(current, null, null);
		},
	);

	registerProjectDeleteRoute(app, db, limitWrites, owned, ownedProject);

	// SPEC.md §7.3.
	app.post(
		"/workspaces/:id/projects/:pid/duplicate",
		{ preHandler: limitWrites },
		async (request, reply) => {
			const params = parseOr400(ProjectParam, request.params, reply);
			if (!params) return;
			const scope = await owned(request, reply);
			if (!scope) return;
			const body = parseOr400(DuplicateProjectRequest, request.body ?? {}, reply);
			if (!body) return reply;
			const row = await ownedProject(scope.workspaceId, params.pid, reply);
			if (!row) return;
			const agent = requireAgent(scope, reply);
			if (!agent) return;

			// A running copy has already reserved its slug, so a retry joins it
			// before the slug check would refuse it (SPEC.md §7.3).
			const key = `duplicate:${row.id}:${slugify(body.name)}`;
			const running = runningOperation(scope.workspaceId, key);
			if (running) return reply.status(202).send(running);

			const slug = await claimableSlug(db, scope.workspaceId, body.name, reply);
			if (slug === null) return reply;
			if ((await projectRoom(db, scope.workspaceId)) <= 0)
				return sendProjectLimit(reply);

			const claimed = claimOperation(
				{
					workspaceId: scope.workspaceId,
					key,
					kind: "duplicate",
					projectId: row.id,
					pointId: null,
					log: request.log,
				},
				reply,
			);
			if (!claimed) return reply;
			const operation = claimed.start(async (background) => {
				// The row is reserved under the budget lock before the copy starts,
				// so a copy is never left on disk that the budget then refuses, and
				// a poll that lists the half-copied folder finds the row already
				// there rather than discovering it (SPEC.md §7.6, §24.2).
				const copy = await reserveProjectRow(db, scope.workspaceId, slug, body.name);
				if (copy === "limit") {
					sendProjectLimit(background);
					return null;
				}
				if (copy === "taken") {
					sendError(
						background,
						409,
						"PROJECT_EXISTS",
						`A project called ${slug} already exists.`,
					);
					return null;
				}
				try {
					await agent.forDirectory(row.directory_id).duplicateProject(row.slug, slug);
				} catch (error) {
					// A row left behind by a failed copy reads as missing until the
					// student deletes it; the agent's answer still matters more.
					await db
						.deleteFrom("projects")
						.where("id", "=", copy.id)
						.execute()
						.catch((cleanup: unknown) => {
							request.log.error(
								{ projectId: copy.id, code: (cleanup as { code?: unknown }).code },
								"reserved project row could not be removed after a failed copy",
							);
						});
					sendAgentError(background, error);
					return null;
				}
				return toProject(copy, null, false);
			});
			return reply.status(202).send(operation);
		},
	);

	// jscpd:ignore-start -- each route spells out its own checks, in order.
	// SPEC.md §7.2.
	app.post(
		"/workspaces/:id/projects/:pid/git-init",
		{ preHandler: limitWrites },
		async (request, reply) => {
			const params = parseOr400(ProjectParam, request.params, reply);
			if (!params) return;
			const scope = await owned(request, reply);
			if (!scope) return;
			const row = await ownedProject(scope.workspaceId, params.pid, reply);
			if (!row) return;
			const agent = requireAgent(scope, reply);
			if (!agent) return;
			try {
				await agent.forDirectory(row.directory_id).gitInit(row.slug);
			} catch (error) {
				return sendAgentError(reply, error);
			}
			return toProject(row, true, false);
		},
	);
	// jscpd:ignore-end

	registerProjectDownloadRoute(app, db, owned, ownedProject);

	registerProjectLayoutRoutes(app, db, workspaceHub, limitWrites, owned, ownedProject);
	registerProjectChatSettingsRoutes(app, db, limitWrites, owned, ownedProject);
}
