import { requireUser } from "@portikus/auth";
import {
	ChecksResponse,
	type CourseSharesResponse,
	MAX_DIFF_REPLY_BYTES,
	NO_LINKS_QUERY,
	ProjectPath,
	type SharedChecksResponse,
	SharedGitDiffResponse,
	SharedGitStatusResponse,
	SharedTreeResponse,
	WorkspaceState,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { AGENT_TIMEOUT_MS, readAgentError } from "../agent-client.js";
import { teachesCourseAsInstructor } from "../courses/membership.js";
import type { ServerDeps } from "../deps.js";
import { CourseParam, parseOr400, sendError } from "../http.js";
import {
	GIT_DIFF_BUDGET_MS,
	GIT_STATUS_BUDGET_MS,
	relayJson,
} from "../workspaces/agent-relay.js";
import {
	claimRelay,
	DOWNLOAD_IDLE_MS,
	headersDeadline,
	idleWatch,
	inlineType,
	queryPath,
	sendEditorFile,
	sendFile,
	treeQuery,
} from "../workspaces/file-relay.js";
import { agentUrl, sendAgentError } from "../workspaces/project-scope.js";
import { ownerInCourseSql } from "../workspaces/project-share.js";
import {
	filterGitStatus,
	filterTree,
	isSecretPath,
} from "../workspaces/secret-paths.js";
import { type SharedScope, sharedProject } from "../workspaces/shared-scope.js";

/** A secret path answers as a missing file, so the name gives nothing away. */
const HIDDEN_MESSAGE = "no such file or directory";

/**
 * Every tree, file and Git read asks the agent to refuse symlinks, so a link
 * with an innocent name cannot show a secret's contents (SPEC.md §5.2).
 */
const NO_LINKS = { [NO_LINKS_QUERY]: "1" };

/** One shared file, text or image only: never a download (ADR 0057). */
async function streamSharedFile(
	scope: SharedScope,
	request: FastifyRequest,
	reply: FastifyReply,
) {
	const path = queryPath(request, reply, { allowRoot: false });
	if (path === null) return;
	const wantsInline = (request.query as { inline?: string }).inline === "1";
	const inline = wantsInline ? inlineType(path) : null;
	if (wantsInline && inline === null) {
		return sendError(
			reply,
			415,
			"VALIDATION_FAILED",
			"Only images and PDF files can be shown here.",
		);
	}
	if (isSecretPath(path)) {
		return sendError(reply, 404, "FILE_NOT_FOUND", HIDDEN_MESSAGE);
	}
	await scope.recordView();

	// The same relay slot and budgets as the owner's own read (SPEC.md §24.2).
	const browserGone = claimRelay(scope.workspaceId, reply);
	if (!browserGone) return;
	const deadline = headersDeadline(browserGone);
	let response: Response;
	try {
		response = await scope.agent.fetchRaw(
			"GET",
			// An inline file streams like a download, as the owner's viewer does.
			agentUrl(
				scope.slug,
				"file",
				inline ? { path, download: "1", ...NO_LINKS } : { path, ...NO_LINKS },
			),
			{ signal: deadline.signal },
		);
	} catch (error) {
		return sendAgentError(reply, error);
	} finally {
		deadline.clear();
	}
	if (!response.ok) return sendAgentError(reply, await readAgentError(response));
	if (!inline) return sendEditorFile(reply, response, path);
	if (!response.body) {
		return sendError(
			reply,
			503,
			"AGENT_UNAVAILABLE",
			"The workspace agent sent no response body.",
		);
	}
	const body = idleWatch(response.body, DOWNLOAD_IDLE_MS, deadline.abort);
	return sendFile(reply, response, body, path, false, inline);
}

/** The checks of a shared project, without their commands. */
function toSharedChecks(checks: ChecksResponse): SharedChecksResponse {
	// Names and results only: a command may carry a token (SPEC.md §5.2).
	const runs = new Map(checks.runs.map((run) => [run.checkId, run]));
	return {
		checks: checks.checks.map((check) => {
			const run = runs.get(check.id);
			return {
				id: check.id,
				name: check.name,
				lastRun: run
					? {
							state: run.state,
							startedAt: run.startedAt,
							endedAt: run.endedAt,
							exitCode: run.exitCode,
						}
					: null,
			};
		}),
		error: checks.error,
	};
}

/**
 * An instructor's read-only view of projects their students shared
 * (SPEC.md §5.2, ADR 0057). Only the reads listed here exist: no search,
 * download, terminal, preview or write ever reaches a shared project. Every
 * answer is `no-store`, so a page cached by the browser outlives no share.
 */
export function registerCourseShareRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db, config } = deps;

	app.register(async (instance) => {
		// Synchronous, like every onSend hook here: see registerRequestLogging.
		instance.addHook("onSend", (_request, reply, payload, done) => {
			reply.header("cache-control", "no-store");
			done(null, payload);
		});

		// The course's current instructors only, never an administrator, and
		// only shares that name this course (SPEC.md §5.2).
		instance.get("/courses/:courseId/shares", async (request, reply) => {
			const user = requireUser(request);
			const params = CourseParam.safeParse(request.params);
			const courseId = params.success ? params.data.courseId : null;
			if (
				!courseId ||
				!(await teachesCourseAsInstructor(db, { userId: user.id, courseId }))
			) {
				return sendError(reply, 404, "NOT_FOUND", "Not found.");
			}
			const rows = await db
				.selectFrom("project_shares")
				.innerJoin("projects", "projects.id", "project_shares.project_id")
				.innerJoin("workspaces", "workspaces.id", "projects.workspace_id")
				.innerJoin("users", "users.id", "workspaces.owner_user_id")
				.select([
					"projects.id as project_id",
					"projects.name",
					"users.id as user_id",
					"users.display_name",
					"project_shares.started_at",
					"project_shares.ends_at",
					"workspaces.state",
				])
				.where("project_shares.course_id", "=", courseId)
				.where("project_shares.ended_at", "is", null)
				.where("project_shares.ends_at", ">", sql<Date>`now()`)
				.where("projects.state", "=", "active")
				.where(ownerInCourseSql(sql.ref<string>("users.id"), courseId))
				.orderBy("users.display_name")
				.orderBy("projects.name")
				.execute();
			const body: CourseSharesResponse = {
				shares: rows.map((row) => ({
					projectId: row.project_id,
					projectName: row.name,
					userId: row.user_id,
					displayName: row.display_name,
					startedAt: new Date(row.started_at).toISOString(),
					endsAt: new Date(row.ends_at).toISOString(),
					workspaceState: WorkspaceState.parse(row.state),
				})),
			};
			return body;
		});

		instance.get(
			"/courses/:courseId/shares/:projectId/tree",
			async (request, reply) => {
				const scope = await sharedProject(db, config, request, reply);
				if (!scope) return;
				const query = treeQuery(request, reply);
				if (query === null) return;
				if (isSecretPath(query.path)) {
					return sendError(reply, 404, "FILE_NOT_FOUND", HIDDEN_MESSAGE);
				}
				await scope.recordView();
				const tree = await relayJson(
					reply,
					request.log,
					scope.agent,
					agentUrl(scope.slug, "tree", { ...query, ...NO_LINKS }),
					SharedTreeResponse,
					AbortSignal.timeout(AGENT_TIMEOUT_MS),
				);
				return tree && filterTree(query.path, tree);
			},
		);

		// Text and images only: never a download (ADR 0057).
		instance.get(
			"/courses/:courseId/shares/:projectId/file",
			async (request, reply) => {
				const scope = await sharedProject(db, config, request, reply);
				if (!scope) return;
				return streamSharedFile(scope, request, reply);
			},
		);

		instance.get(
			"/courses/:courseId/shares/:projectId/git/status",
			async (request, reply) => {
				const scope = await sharedProject(db, config, request, reply);
				if (!scope) return;
				await scope.recordView();
				const status = await relayJson(
					reply,
					request.log,
					scope.agent,
					agentUrl(scope.slug, "git/status", { hidden: "false", ...NO_LINKS }),
					SharedGitStatusResponse,
					AbortSignal.timeout(GIT_STATUS_BUDGET_MS),
				);
				return status && filterGitStatus(status);
			},
		);

		// HEAD against the working tree only; no ref (ADR 0057).
		instance.get(
			"/courses/:courseId/shares/:projectId/git/diff",
			async (request, reply) => {
				const scope = await sharedProject(db, config, request, reply);
				if (!scope) return;
				const path = parseOr400(
					ProjectPath,
					(request.query as { path?: unknown }).path,
					reply,
					"that path is not inside the project",
				);
				if (path === null) return reply;
				if (isSecretPath(path)) {
					return sendError(reply, 404, "FILE_NOT_FOUND", HIDDEN_MESSAGE);
				}
				await scope.recordView();
				const diff = await relayJson(
					reply,
					request.log,
					scope.agent,
					agentUrl(scope.slug, "git/diff", { path, ...NO_LINKS }),
					SharedGitDiffResponse,
					AbortSignal.timeout(GIT_DIFF_BUDGET_MS),
					undefined,
					MAX_DIFF_REPLY_BYTES,
				);
				if (!diff) return;
				// A rename from a secret would show the secret's old content.
				if (diff.oldPath !== undefined && isSecretPath(diff.oldPath)) {
					return sendError(reply, 404, "FILE_NOT_FOUND", HIDDEN_MESSAGE);
				}
				return diff;
			},
		);

		instance.get(
			"/courses/:courseId/shares/:projectId/checks",
			async (request, reply) => {
				const scope = await sharedProject(db, config, request, reply);
				if (!scope) return;
				await scope.recordView();
				const checks = await relayJson(
					reply,
					request.log,
					scope.agent,
					agentUrl(scope.slug, "checks"),
					ChecksResponse,
					AbortSignal.timeout(AGENT_TIMEOUT_MS),
				);
				if (!checks) return;
				return toSharedChecks(checks);
			},
		);
	});
}
