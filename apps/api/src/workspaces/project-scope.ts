import { requireUser } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import {
	type AgentErrorCode,
	type ApiErrorCode,
	NOT_A_REPOSITORY_MESSAGE,
	PATTERN_INVALID_MESSAGE,
	type Project,
	UNKNOWN_REF_MESSAGE,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import { AgentCallError, type AgentClient, agentClientFor } from "../agent-client.js";
import { ProjectParam, sendError, sendWorkspaceNotFound } from "../http.js";
import { findWorkspaceOwnedBy } from "./workspace-view.js";

/** Where every project directory lives inside the workspace (SPEC.md §7.1). */
const PROJECTS_ROOT = "/home/student/projects";

export function projectPath(slug: string): string {
	return `${PROJECTS_ROOT}/${slug}`;
}

export type ProjectRow = Selectable<Database["projects"]>;

/** A project row as the API answers it; the two flags are null when the agent was not asked. */
export function toProject(
	row: ProjectRow,
	isGitRepo: boolean | null,
	missing: boolean | null,
): Project {
	return {
		id: row.id,
		workspaceId: row.workspace_id,
		slug: row.slug,
		name: row.name,
		path: row.path,
		state: row.state as Project["state"],
		source: row.source as Project["source"],
		isGitRepo,
		missing,
		createdAt: row.created_at.toISOString(),
		archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
	};
}

/** The agent path for one route of one project. */
export function agentUrl(
	slug: string,
	route: string,
	query: Record<string, string> = {},
) {
	const search = new URLSearchParams(query).toString();
	return `/projects/${encodeURIComponent(slug)}/${route}${search ? `?${search}` : ""}`;
}

const WorkspaceParam = z.object({ id: z.string().uuid() });

export interface Scope {
	workspaceId: string;
	/** Whether the workspace itself is running, whatever the agent's state. */
	running: boolean;
	agent: AgentClient | null;
	/** The agent of a workspace in error, for reads that still help there (SPEC.md §28). */
	errorAgent: AgentClient | null;
}

/** The caller's own workspace, or null after answering the refusal. */
export type OwnedScope = (
	request: FastifyRequest,
	reply: FastifyReply,
) => Promise<Scope | null>;

/** One project row of that workspace, or null after answering 404. */
export type OwnedProject = (
	workspaceId: string,
	projectId: string,
	reply: FastifyReply,
) => Promise<ProjectRow | null>;

/** Clone and template failures the student can act on (SPEC.md §7.6). */
const GIT_MESSAGE = {
	GIT_AUTH_REQUIRED:
		"That repository needs a sign-in. Use a public repository, or set up a Git credential in a terminal first.",
	GIT_REPO_NOT_FOUND: "No repository was found at that address.",
	GIT_UNREACHABLE: "The workspace could not reach that address.",
	GIT_TIMED_OUT:
		"Git took too long and was stopped. Try again, or clone it in a terminal.",
	GIT_OUTPUT_TOO_LARGE:
		"Git printed more than the workspace allows. Try it in a terminal.",
	GIT_FAILED: "Git could not finish that operation.",
};

/**
 * The status, code and message each agent error becomes (SPEC.md §27). The
 * agent's own message is never relayed: it can carry text the workspace
 * wrote, such as Git's output, and a relayed message reaches the browser and
 * the request log (SPEC.md §24.1, §24.8, ADR 0012).
 */
const AGENT_ERRORS: Partial<Record<AgentErrorCode, [number, ApiErrorCode, string]>> = {
	PROJECT_EXISTS: [409, "PROJECT_EXISTS", "A project with that name already exists."],
	PROJECT_NOT_FOUND: [
		404,
		"PROJECT_NOT_FOUND",
		"That project was not found in the workspace.",
	],
	INVALID_SLUG: [400, "INVALID_SLUG", "That project name is not allowed."],
	INVALID_URL: [400, "INVALID_URL", "That repository address cannot be cloned."],
	GIT_AUTH_REQUIRED: [400, "GIT_FAILED", GIT_MESSAGE.GIT_AUTH_REQUIRED],
	GIT_REPO_NOT_FOUND: [400, "GIT_FAILED", GIT_MESSAGE.GIT_REPO_NOT_FOUND],
	GIT_UNREACHABLE: [400, "GIT_FAILED", GIT_MESSAGE.GIT_UNREACHABLE],
	GIT_TIMED_OUT: [400, "GIT_FAILED", GIT_MESSAGE.GIT_TIMED_OUT],
	GIT_OUTPUT_TOO_LARGE: [400, "GIT_FAILED", GIT_MESSAGE.GIT_OUTPUT_TOO_LARGE],
	GIT_FAILED: [400, "GIT_FAILED", GIT_MESSAGE.GIT_FAILED],
	COPY_FAILED: [
		500,
		"COPY_FAILED",
		"The project could not be copied. A file or folder in it could not be read.",
	],
	PATH_INVALID: [400, "PATH_INVALID", "That path is not allowed."],
	FILE_NOT_FOUND: [404, "FILE_NOT_FOUND", "That file or folder was not found."],
	FILE_EXISTS: [409, "FILE_EXISTS", "Something with that name already exists."],
	DIRECTORY_EXISTS: [409, "DIRECTORY_EXISTS", "A folder already has that name."],
	FILE_CHANGED: [412, "FILE_CHANGED", "The file changed on disk since it was opened."],
	FILE_TOO_LARGE: [413, "FILE_TOO_LARGE", "That is over the size limit."],
	NOT_A_DIRECTORY: [400, "NOT_A_DIRECTORY", "That is not a folder."],
	ARCHIVE_INVALID: [
		422,
		"ARCHIVE_INVALID",
		"That zip file is damaged or unsafe to unpack.",
	],
	BAD_REQUEST: [
		400,
		"VALIDATION_FAILED",
		"The workspace could not carry out that request.",
	],
	CHECK_NOT_FOUND: [404, "CHECK_NOT_FOUND", "That check was not found."],
	CHECK_RUNNING: [409, "CHECK_RUNNING", "That check is already running."],
	CHECK_NOT_RUNNING: [404, "CHECK_NOT_RUNNING", "That check is not running."],
	PATTERN_INVALID: [400, "PATTERN_INVALID", PATTERN_INVALID_MESSAGE],
	// Recovery points (SPEC.md §15, ADR 0020). There is no API code for a
	// refused archive, so it reads as a request that cannot be carried out.
	BUSY: [
		409,
		"BUSY",
		"The workspace is busy with another operation. Try again shortly.",
	],
	STORAGE_FULL: [
		507,
		"STORAGE_FULL",
		"Your home folder is full. Delete files, then try again.",
	],
	RECOVERY_POINT_INVALID: [
		422,
		"VALIDATION_FAILED",
		"That recovery point could not be read.",
	],
	RESTORE_INCOMPLETE: [
		500,
		"INTERNAL",
		"The project may be partly restored. Restore the 'Before restore' point to undo.",
	],
	INTERNAL: [500, "INTERNAL", "The workspace could not complete that request."],
	ROLLBACK_COPY_EXISTS: [409, "BUSY", "A previous restore left files set aside."],
	// The agent answers these with a 500 of its own, so the control plane is
	// reporting a failure upstream of it rather than one of its own.
	SEARCH_FAILED: [502, "SEARCH_FAILED", "The search could not be completed."],
	WATCH_FAILED: [
		502,
		"WATCH_FAILED",
		"The workspace could not watch that project for changes.",
	],
};

/** The agent's own fixed messages, relayed only on an exact match (SPEC.md §24.8). */
const RELAYED_MESSAGES = new Set([UNKNOWN_REF_MESSAGE, NOT_A_REPOSITORY_MESSAGE]);

/** Report an agent failure to the browser; anything else is a real error. */
export function sendAgentError(reply: FastifyReply, error: unknown): FastifyReply {
	if (!(error instanceof AgentCallError)) throw error;
	const mapped =
		error.code === "AGENT_UNAVAILABLE" ? undefined : AGENT_ERRORS[error.code];
	if (mapped) {
		const message = RELAYED_MESSAGES.has(error.message) ? error.message : mapped[2];
		return sendError(reply, mapped[0], mapped[1], message);
	}
	return sendError(
		reply,
		503,
		"AGENT_UNAVAILABLE",
		"The workspace agent could not be reached.",
	);
}

/**
 * Load the workspace for its owner, plus an agent client when the workspace
 * is running. Returns null after answering, so callers just return. This is
 * the one ownership check every project and file route goes through: an
 * administrator is not an owner and gets the same 404 (SPEC.md §5.2, §24.6).
 */
export async function ownedScope(
	db: Kysely<Database>,
	config: ApiConfig,
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<Scope | null> {
	const user = requireUser(request);
	const params = WorkspaceParam.safeParse(request.params);
	if (!params.success) {
		sendError(reply, 400, "VALIDATION_FAILED", params.error.message);
		return null;
	}
	const workspace = await findWorkspaceOwnedBy(db, params.data.id, user.id);
	if (!workspace) {
		sendWorkspaceNotFound(reply);
		return null;
	}
	const running = workspace.state === "running";
	const agent = agentClientFor(workspace, config.AGENT_PORT);
	return {
		workspaceId: params.data.id,
		running,
		agent: running ? agent : null,
		// A missing instance's recorded address may now belong to another one: never send it our token.
		errorAgent:
			workspace.state === "error" && workspace.error_code !== "INSTANCE_MISSING"
				? agent
				: null,
	};
}

/**
 * The agent for an operation that needs one, or null after answering. A
 * stopped workspace is the student's problem to fix; a running workspace
 * with no reachable agent is ours.
 */
export function requireAgent(scope: Scope, reply: FastifyReply): AgentClient | null {
	if (scope.agent) return scope.agent;
	if (scope.running) {
		sendError(reply, 503, "AGENT_UNAVAILABLE", "The workspace agent is not reachable.");
		return null;
	}
	sendError(
		reply,
		409,
		"AGENT_UNAVAILABLE",
		"The workspace is not running yet. Start it and try again.",
	);
	return null;
}

/** The project row of this workspace, or null after answering 404. */
export async function ownedProject(
	db: Kysely<Database>,
	workspaceId: string,
	projectId: string,
	reply: FastifyReply,
): Promise<ProjectRow | null> {
	const row = await db
		.selectFrom("projects")
		.selectAll()
		.where("id", "=", projectId)
		.where("workspace_id", "=", workspaceId)
		.executeTakeFirst();
	if (!row) {
		sendError(reply, 404, "PROJECT_NOT_FOUND", "Project not found");
		return null;
	}
	return row;
}

/** The project and agent one brokered project route works against. */
export interface ProjectScope {
	/** Bound to the directory the row recorded (SPEC.md §7.6). */
	agent: AgentClient;
	slug: string;
	workspaceId: string;
}

/**
 * The single ownership gate every brokered project route goes through: the
 * workspace for its owner, the project inside it and the agent, or null
 * after answering (SPEC.md §5.2, §24.6).
 */
export async function scopedProject(
	db: Kysely<Database>,
	config: ApiConfig,
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<ProjectScope | null> {
	const params = ProjectParam.safeParse(request.params);
	if (!params.success) {
		sendError(reply, 400, "VALIDATION_FAILED", params.error.message);
		return null;
	}
	const scope = await ownedScope(db, config, request, reply);
	if (!scope) return null;
	const row = await ownedProject(db, scope.workspaceId, params.data.pid, reply);
	if (!row) return null;
	const agent = requireAgent(scope, reply);
	if (!agent) return null;
	return {
		agent: agent.forDirectory(row.directory_id),
		slug: row.slug,
		workspaceId: scope.workspaceId,
	};
}
