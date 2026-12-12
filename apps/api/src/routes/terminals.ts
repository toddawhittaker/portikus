import type { WebSocket } from "@fastify/websocket";
import { requireUser } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import {
	CloseCode,
	type CodingAgent,
	CreateTerminalRequest,
	MAX_TERMINALS_PER_WORKSPACE,
	type Terminal,
	type TerminalList,
	TerminalSizeQuery,
	TerminalTheme,
	UpdateTerminalRequest,
} from "@portikus/contracts";
import {
	countProjectPoints,
	type Database,
	MAX_POINTS_PER_PROJECT,
} from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type Kysely, sql } from "kysely";
import { z } from "zod";
import { AgentCallError, type AgentClient, agentClientFor } from "../agent-client.js";
import { ownerAgentKey } from "../agent-keys/store.js";
import type { ServerDeps } from "../deps.js";
import {
	parseOr400,
	sendError,
	sendWorkspaceNotFound,
	TerminalParam,
	UuidParam,
} from "../http.js";
import { toEditorSettings } from "../users/editor-settings.js";
import { switchChatAgent } from "../workspaces/chat-agent-switch.js";
import {
	InstitutionalKeyRefused,
	launcherFields,
	refuseInstitutionalKey,
} from "../workspaces/launcher-env.js";
import {
	createPendingWork,
	dropPresence,
	openPresence,
	workspaceUpgradeGuard,
} from "../workspaces/presence.js";
import { makeRecoveryPoint } from "../workspaces/recovery-points.js";
import { pipeTerminal } from "../workspaces/terminal-pipe.js";
import { terminalSockets } from "../workspaces/terminal-sockets.js";
import { findWorkspaceOwnedBy } from "../workspaces/workspace-view.js";

/** Optional project filter on the terminal listing (SPEC.md §7.5). */
const ListQuery = z.object({ projectId: z.string().uuid().optional() });

/** Working directory a terminal gets when the caller does not choose one (SPEC.md §9.4). */
const DEFAULT_CWD = "/home/student/projects";

/** How many ended terminals the listing keeps, newest first (SPEC.md §9.6). */
const MAX_ENDED_LISTED = 20;

/** Longest a new agent session waits for its recovery point (ADR 0020). */
const AGENT_SESSION_POINT_TIMEOUT_MS = 30_000;

/** Full object id, SHA-1 or SHA-256. Anything else is not a baseline. */
const GIT_OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

function gitObjectOrNull(value: string | null): string | null {
	if (value !== null && GIT_OBJECT_ID.test(value)) return value;
	return null;
}

function toTerminal(row: {
	id: string;
	workspace_id: string;
	name: string;
	cwd: string;
	position: number;
	project_id: string | null;
	theme: string;
	agent: CodingAgent | null;
	kind: string;
	baseline_object_id: string | null;
	baseline_head: string | null;
	recovery_point_id: string | null;
	created_at: Date;
	ended_at: Date | null;
}): Terminal {
	return {
		id: row.id,
		workspaceId: row.workspace_id,
		name: row.name,
		cwd: row.cwd,
		position: row.position,
		projectId: row.project_id,
		createdAt: row.created_at.toISOString(),
		endedAt: row.ended_at ? row.ended_at.toISOString() : null,
		// A row written before migration 0010, or by hand, reads as dark.
		theme: TerminalTheme.catch("dark").parse(row.theme),
		kind: row.kind === "chat" ? "chat" : "terminal",
		agent: row.agent,
		baselineObjectId: gitObjectOrNull(row.baseline_object_id),
		baselineHead: gitObjectOrNull(row.baseline_head),
		recoveryPointId: row.recovery_point_id,
	};
}

/** A default terminal name, which is a number we are free to reassign. */
const DEFAULT_NAME = /^Terminal (\d+)$/;

/**
 * Pick the name for a new terminal in one project (SPEC.md §9.6, §9.7).
 * A terminal created where an ended terminal used to be takes that terminal's
 * chosen name back; otherwise the name is the lowest "Terminal N" no live
 * terminal of the project is using, so a second project also starts at 1.
 */
function chooseTerminalName(
	rows: Array<{
		name: string;
		project_id: string | null;
		ended_at: Date | null;
		position: number;
		created_at: Date;
	}>,
	projectId: string | null,
): string {
	const inProject = rows.filter((row) => row.project_id === projectId);
	const live = inProject.filter((row) => row.ended_at === null);
	const liveNames = new Set(live.map((row) => row.name));

	const [reusable] = inProject
		.filter(
			(row) =>
				row.ended_at !== null &&
				!liveNames.has(row.name) &&
				!DEFAULT_NAME.test(row.name),
		)
		.sort(
			(a, b) =>
				a.position - b.position || a.created_at.getTime() - b.created_at.getTime(),
		);
	if (reusable) return reusable.name;

	const taken = new Set<number>();
	for (const row of live) {
		const match = DEFAULT_NAME.exec(row.name);
		if (match) taken.add(Number(match[1]));
	}
	let number = 1;
	while (taken.has(number)) number += 1;
	return `Terminal ${number}`;
}

/**
 * The settings a new terminal of this user starts with: the colour scheme
 * and the zone its shell runs in. Once the terminal
 * exists, its own row decides the scheme.
 */
async function userTerminalSettings(
	db: Kysely<Database>,
	userId: string,
): Promise<{ terminalTheme: TerminalTheme; timezone: string }> {
	const row = await db
		.selectFrom("users")
		.select("editor_settings")
		.where("id", "=", userId)
		.executeTakeFirst();
	const settings = toEditorSettings(row?.editor_settings);
	return { terminalTheme: settings.terminalTheme, timezone: settings.timezone };
}

interface TerminalProject {
	id: string;
	slug: string;
	path: string;
}

function terminalProject(
	db: Kysely<Database>,
	workspaceId: string,
	projectId: string,
): Promise<TerminalProject | undefined> {
	return db
		.selectFrom("projects")
		.select(["id", "slug", "path"])
		.where("id", "=", projectId)
		.where("workspace_id", "=", workspaceId)
		.executeTakeFirst();
}

/** The answer to an agent that could not create a terminal. */
function createFailed(reply: FastifyReply, error: unknown) {
	// A broken rule of the platform, not a failure of the agent: it must be seen.
	if (error instanceof InstitutionalKeyRefused) throw error;
	// The agent is student-controlled, so the words are ours, never its own
	// message (SPEC.md §24.1, §24.8).
	if (error instanceof AgentCallError && error.code === "INVALID_CWD") {
		return sendError(
			reply,
			400,
			"VALIDATION_FAILED",
			"That folder is not available in your workspace.",
		);
	}
	return sendError(
		reply,
		503,
		"AGENT_UNAVAILABLE",
		"The workspace agent could not create the terminal.",
	);
}

/**
 * The project a new terminal belongs to (SPEC.md §7.5), and, for a resumed
 * chat, proof that the old id is an ended chat of this workspace (§9.7).
 */
async function createRefs(
	db: Kysely<Database>,
	workspaceId: string,
	body: CreateTerminalRequest,
	rows: Array<{ id: string; kind: string; agent: string | null; ended_at: unknown }>,
): Promise<
	| { ok: true; project: TerminalProject | null }
	| {
			ok: false;
			status: 400 | 404;
			code: "PROJECT_NOT_FOUND" | "TERMINAL_NOT_FOUND" | "VALIDATION_FAILED";
			message: string;
	  }
> {
	const project = body.projectId
		? await terminalProject(db, workspaceId, body.projectId)
		: null;
	if (project === undefined) {
		return {
			ok: false,
			status: 404,
			code: "PROJECT_NOT_FOUND",
			message: "Project not found",
		};
	}
	if (body.resumeChatOf !== undefined) {
		const old = rows.find(
			(row) =>
				row.id === body.resumeChatOf && row.kind === "chat" && row.ended_at !== null,
		);
		if (!old) {
			return {
				ok: false,
				status: 404,
				code: "TERMINAL_NOT_FOUND",
				message: "Terminal not found",
			};
		}
		// Each agent keeps its own session, so one cannot continue the other's.
		if (old.agent !== body.agent) {
			return {
				ok: false,
				status: 400,
				code: "VALIDATION_FAILED",
				message: "A chat can only continue a chat of the same agent.",
			};
		}
	}
	return { ok: true, project };
}

/**
 * Insert a new terminal's row, or answer false when the workspace is at its
 * cap. The early check can race a parallel create; the lock makes the
 * recount, the name, the position and the insert one step so the cap holds
 * and parallel creates never share a name (SPEC.md 9.7).
 */
async function insertCapped(
	db: Kysely<Database>,
	workspaceId: string,
	body: CreateTerminalRequest,
	row: { id: string; cwd: string; theme: TerminalTheme; projectId: string | null },
): Promise<boolean> {
	return db.transaction().execute(async (trx) => {
		await sql`select pg_advisory_xact_lock(hashtext('portikus.terminal-create'), hashtext(${workspaceId}))`.execute(
			trx,
		);
		const locked = await listTerminalRows(trx, workspaceId).execute();
		if (
			locked.filter((terminal) => terminal.ended_at === null).length >=
			MAX_TERMINALS_PER_WORKSPACE
		) {
			return false;
		}
		const position = locked.reduce(
			(max, terminal) => Math.max(max, terminal.position + 1),
			0,
		);
		const name = body.name ?? chooseTerminalName(locked, row.projectId);
		await trx
			.insertInto("terminals")
			.values({
				id: row.id,
				workspace_id: workspaceId,
				name,
				cwd: row.cwd,
				position,
				project_id: row.projectId,
				theme: row.theme,
				agent: body.agent ?? null,
				kind: body.kind ?? "terminal",
			})
			.execute();
		return true;
	});
}

/**
 * Start a new terminal's tmux session. Its Git baselines are null when the
 * agent sent none it could vouch for.
 */
async function startSession(
	agent: AgentClient,
	body: CreateTerminalRequest,
	session: { id: string; cwd: string; theme: TerminalTheme; timezone: string },
	nodeEnv: ApiConfig["NODE_ENV"],
	ownerKey: string | undefined,
): Promise<{ objectId: string | null; head: string | null }> {
	const resumeChatOf = body.resumeChatOf;
	const launch = {
		...session,
		...launcherFields(body.agent, nodeEnv, ownerKey),
		...(body.kind === "chat" ? { kind: "chat" as const } : {}),
		...(resumeChatOf && { resumeChatOf }),
	};
	refuseInstitutionalKey(launch, nodeEnv, [ownerKey]);
	const created = await agent.createTerminal(launch);
	return {
		objectId: gitObjectOrNull(created.baselineObjectId),
		head: gitObjectOrNull(created.baselineHead),
	};
}

function listTerminalRows(db: Kysely<Database>, workspaceId: string) {
	return db
		.selectFrom("terminals")
		.selectAll()
		.where("workspace_id", "=", workspaceId)
		.orderBy("position")
		.orderBy("created_at");
}

/**
 * Terminal metadata and the browser end of the terminal transport
 * (SPEC.md §9.3, §9.6, §9.7; ADR 0009). The API is a byte pipe: it forwards
 * frames between the browser and the workspace agent without reading them.
 */
export function registerTerminalRoutes(
	app: FastifyInstance,
	{ db, config }: ServerDeps,
): void {
	const { track, drain } = createPendingWork();

	// Durable metadata only; the agent is not asked.
	app.get("/workspaces/:id/terminals", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const workspace = await findWorkspaceOwnedBy(db, params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}

		const filter = parseOr400(ListQuery, request.query ?? {}, reply);
		if (!filter) return reply;
		const projectId = filter.projectId;

		// One snapshot for both reads, so a terminal that ends between them is
		// not listed once open and once ended.
		const { open, ended } = await db
			.transaction()
			.setIsolationLevel("repeatable read")
			.execute(async (trx) => {
				let openQuery = listTerminalRows(trx, params.id).where("ended_at", "is", null);
				if (projectId) openQuery = openQuery.where("project_id", "=", projectId);
				const open = await openQuery.execute();

				// Old terminals are history, not a list that grows without bound.
				let endedQuery = trx
					.selectFrom("terminals")
					.selectAll()
					.where("workspace_id", "=", params.id)
					.where("ended_at", "is not", null);
				if (projectId) endedQuery = endedQuery.where("project_id", "=", projectId);
				const ended = await endedQuery
					.orderBy("ended_at", "desc")
					.limit(MAX_ENDED_LISTED)
					.execute();
				return { open, ended };
			});

		const rows = [...open, ...ended].sort(
			(a, b) =>
				a.position - b.position || a.created_at.getTime() - b.created_at.getTime(),
		);
		const body: TerminalList = { terminals: rows.map(toTerminal) };
		return body;
	});

	/**
	 * A coding agent's session gets a recovery point first, so the state
	 * before it can be restored (SPEC.md §10.9). It fails open, giving null.
	 */
	async function agentSessionPoint(
		request: FastifyRequest,
		agent: AgentClient,
		workspaceId: string,
		project: TerminalProject,
		userId: string,
	): Promise<string | null> {
		try {
			if ((await countProjectPoints(db, project.id)) >= MAX_POINTS_PER_PROJECT) {
				// Ids only (ADR 0012); the student is not told .
				request.log.warn(
					{ workspaceId, projectId: project.id },
					"agent-session recovery point skipped: point cap",
				);
			} else {
				const point = await makeRecoveryPoint(db, config, agent, {
					workspaceId,
					project,
					reason: "agent-session",
					createdBy: userId,
					timeoutMs: AGENT_SESSION_POINT_TIMEOUT_MS,
				});
				return point.id;
			}
		} catch (error) {
			request.log.warn(
				{
					workspaceId,
					projectId: project.id,
					code: error instanceof AgentCallError ? error.code : "INTERNAL",
				},
				"agent-session recovery point failed",
			);
		}
		return null;
	}

	/** End a tmux session whose row is gone; one already ended is fine. */
	async function endOrphanSession(
		agent: AgentClient,
		terminalId: string,
	): Promise<void> {
		try {
			await agent.deleteTerminal(terminalId);
		} catch (error) {
			if (!(error instanceof AgentCallError && error.code === "TERMINAL_NOT_FOUND")) {
				throw error;
			}
		}
	}

	app.post("/workspaces/:id/terminals", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const body = parseOr400(CreateTerminalRequest, request.body ?? {}, reply);
		if (!body) return reply;

		const workspace = await findWorkspaceOwnedBy(db, params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}

		const agent = agentClientFor(workspace, config.AGENT_PORT);
		if (workspace.state !== "running" || !agent) {
			return sendError(
				reply,
				409,
				"AGENT_UNAVAILABLE",
				"The workspace is not running yet. Start it and try again.",
			);
		}

		const rows = await listTerminalRows(db, params.id).execute();
		const open = rows.filter((row) => row.ended_at === null);
		if (open.length >= MAX_TERMINALS_PER_WORKSPACE) {
			return terminalLimit(reply);
		}

		const refs = await createRefs(db, params.id, body, rows);
		if (!refs.ok) return sendError(reply, refs.status, refs.code, refs.message);
		const { project } = refs;

		const id = crypto.randomUUID();
		const cwd = body.cwd ?? project?.path ?? DEFAULT_CWD;
		// A new terminal starts in the scheme the user chose in their settings
		// unless the caller asked for one outright, and in
		// the zone they chose.
		const settings = await userTerminalSettings(db, user.id);
		const theme = body.theme ?? settings.terminalTheme;

		const inserted = await insertCapped(db, params.id, body, {
			id,
			cwd,
			theme,
			projectId: project ? project.id : null,
		});
		if (!inserted) return terminalLimit(reply);

		// Taken only once the capped insert holds, so a refused create leaves
		// no point behind (SPEC.md 9.7), and still before the session starts.
		const recoveryPointId =
			body.agent !== undefined && project
				? await agentSessionPoint(request, agent, params.id, project, user.id)
				: null;

		let baseline: { objectId: string | null; head: string | null };
		try {
			baseline = await startSession(
				agent,
				body,
				{
					id,
					cwd,
					theme,
					timezone: settings.timezone,
				},
				config.NODE_ENV,
				body.agent === undefined
					? undefined
					: await ownerAgentKey(db, config, workspace, user.id, body.agent),
			);
		} catch (error) {
			// The row only means something if the agent has the tmux session.
			await db.deleteFrom("terminals").where("id", "=", id).execute();
			return createFailed(reply, error);
		}

		const saved = await db
			.updateTable("terminals")
			.set({
				baseline_object_id: baseline.objectId,
				baseline_head: baseline.head,
				recovery_point_id: recoveryPointId,
			})
			.where("id", "=", id)
			.returningAll()
			.executeTakeFirst();
		if (!saved) {
			// Closed while the recovery point or the session was being made;
			// the tmux session must not outlive its row.
			await endOrphanSession(agent, id);
			return sendError(reply, 404, "TERMINAL_NOT_FOUND", "Terminal not found");
		}

		return reply.status(201).send(toTerminal(saved));
	});

	// Display name, colour scheme, or
	// both (SPEC.md §9.6). A scheme change repaints the browser;
	// the shell that is already running keeps the COLORFGBG it started with.
	// jscpd:ignore-start -- each route spells out its own checks, in order.
	app.patch("/workspaces/:id/terminals/:tid", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(TerminalParam, request.params, reply);
		if (!params) return;
		const body = parseOr400(UpdateTerminalRequest, request.body ?? {}, reply);
		if (!body) return reply;

		const workspace = await findWorkspaceOwnedBy(db, params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}

		if (body.agent !== undefined) {
			// A swap launches an agent, so it gets the same point a launch does (SPEC.md §15.6, §15.10).
			const refused = await switchChatAgent(
				db,
				config,
				workspace,
				user.id,
				params.tid,
				body.agent,
				async (agent, projectId) => {
					const project = projectId
						? await terminalProject(db, params.id, projectId)
						: undefined;
					if (project)
						await agentSessionPoint(request, agent, params.id, project, user.id);
				},
			);
			if (refused)
				return sendError(reply, refused.status, refused.code, refused.message);
		}

		// The swap set the agent itself, only if no other swap had.
		const changes = {
			...(body.name === undefined ? {} : { name: body.name }),
			...(body.theme === undefined ? {} : { theme: body.theme }),
		};
		const updated =
			Object.keys(changes).length === 0
				? await db
						.selectFrom("terminals")
						.selectAll()
						.where("id", "=", params.tid)
						.where("workspace_id", "=", params.id)
						.executeTakeFirst()
				: await db
						.updateTable("terminals")
						.set(changes)
						.where("id", "=", params.tid)
						.where("workspace_id", "=", params.id)
						.returningAll()
						.executeTakeFirst();
		if (!updated) {
			return sendError(reply, 404, "TERMINAL_NOT_FOUND", "Terminal not found");
		}
		return toTerminal(updated);
	});
	// jscpd:ignore-end

	// Closing is a user action, so the
	// terminal goes away entirely (SPEC.md §9.3). The "ended" state is for
	// terminals the platform ended, which the worker marks (SPEC.md §9.7).
	app.delete("/workspaces/:id/terminals/:tid", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(TerminalParam, request.params, reply);
		if (!params) return;

		const workspace = await findWorkspaceOwnedBy(db, params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}

		const row = await db
			.selectFrom("terminals")
			.selectAll()
			.where("id", "=", params.tid)
			.where("workspace_id", "=", params.id)
			.executeTakeFirst();
		if (!row) {
			return sendError(reply, 404, "TERMINAL_NOT_FOUND", "Terminal not found");
		}

		const agent = agentClientFor(workspace, config.AGENT_PORT);
		if (agent && row.ended_at === null) {
			try {
				await agent.deleteTerminal(row.id);
			} catch (error) {
				// A session the agent has already lost is still a closed terminal.
				const gone =
					error instanceof AgentCallError &&
					(error.code === "TERMINAL_NOT_FOUND" || error.code === "AGENT_UNAVAILABLE");
				if (!gone) throw error;
			}
		}

		await db.deleteFrom("terminals").where("id", "=", row.id).execute();

		return reply.status(204).send();
	});

	// The browser end of the pipe.
	app.get(
		"/workspaces/:id/terminals/:tid/ws",
		{
			websocket: true,
			// A HEAD twin would reach the socket handler and crash.
			exposeHeadRoute: false,
			preHandler: [
				workspaceUpgradeGuard(db, config, { ownerOnly: true }),
				async (request, reply) => {
					const params = TerminalParam.safeParse(request.params);
					if (!params.success) {
						return reply
							.status(400)
							.send({ code: "VALIDATION_FAILED", message: params.error.message });
					}
					const terminal = await db
						.selectFrom("terminals")
						.selectAll()
						.where("id", "=", params.data.tid)
						.where("workspace_id", "=", params.data.id)
						.where("ended_at", "is", null)
						// A chat tab has its own socket (SPEC.md §9.7).
						.where("kind", "=", "terminal")
						.executeTakeFirst();
					if (!terminal) {
						return reply
							.status(404)
							.send({ code: "TERMINAL_NOT_FOUND", message: "Terminal not found" });
					}
				},
			],
		},
		async (socket: WebSocket, request: FastifyRequest) => {
			// Hold incoming frames until the pipe's listeners are attached, so a
			// browser that closes during this setup cannot be missed.
			socket.pause();

			const { id: workspaceId, tid: terminalId } = request.params as {
				id: string;
				tid: string;
			};
			const workspace = request.workspaceRow ?? null;
			const agent = workspace ? agentClientFor(workspace, config.AGENT_PORT) : null;
			if (!agent) {
				socket.close(1011, "agent unavailable");
				socket.resume();
				return;
			}

			const size = TerminalSizeQuery.parse(request.query ?? {});
			// The guard is owner-only, so the owner is the user on this socket.
			const userId = workspace?.owner_user_id ?? "";
			if (!terminalSockets.take(userId)) {
				socket.close(CloseCode.TOO_MANY_SOCKETS, "too many terminal connections");
				socket.resume();
				return;
			}

			const connectionId = crypto.randomUUID();
			try {
				await openPresence(db, workspaceId, connectionId);
			} catch (error) {
				terminalSockets.release(userId);
				throw error;
			}

			if (socket.readyState !== socket.OPEN) {
				// The browser gave up while we were writing presence.
				terminalSockets.release(userId);
				track(
					dropPresence(db, connectionId).catch((error) => {
						request.log.error(
							{ err: error, connectionId },
							"failed to delete workspace connection",
						);
					}),
				);
				socket.resume();
				return;
			}

			track(
				pipeTerminal({
					db,
					socket,
					agent,
					workspaceId,
					terminalId,
					connectionId,
					log: request.log,
					sessionToken: request.sessionToken,
					cols: size.cols,
					rows: size.rows,
				}).finally(() => terminalSockets.release(userId)),
			);
			socket.resume();
		},
	);

	app.addHook("onClose", drain);
}

function terminalLimit(reply: FastifyReply): FastifyReply {
	return sendError(
		reply,
		409,
		"TERMINAL_LIMIT",
		`A workspace may have at most ${MAX_TERMINALS_PER_WORKSPACE} terminals open.`,
	);
}
