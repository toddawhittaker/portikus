import { requireUser } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import { type Database, recordAudit, recordNotification } from "@portikus/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type Kysely, sql } from "kysely";
import { type AgentClient, agentClientFor } from "../agent-client.js";
import { teachesCourseAsInstructor } from "../courses/membership.js";
import { CourseSharedParam, sendError } from "../http.js";
import { ownerInCourse } from "./project-share.js";

/** The shared project one read works against. */
export interface SharedScope {
	/** Bound to the directory the row recorded, so a replacement is never read (SPEC.md §7.6). */
	agent: AgentClient;
	slug: string;
	workspaceId: string;
	/** Count this read as a view; call it only once the request is known good. */
	recordView: () => Promise<void>;
}

/** Title of the notice a student gets on each instructor's first view. */
export const SHARE_VIEWED_TITLE = "An instructor opened your shared project";

/**
 * The single gate every shared read goes through (SPEC.md §5.2, ADR 0057):
 * the share is open, unexpired and names this course, the project is active,
 * the viewer is a current instructor of the course and not an administrator,
 * and the owner is still a member of it, all re-read on each request so a
 * removal or an end takes effect on the next read. Anything else is 404, the
 * same answer as a project that does not exist. Returns null after answering.
 * The caller records the view after its own checks, so a refused request
 * is never a view.
 *
 * It never opens presence and never asks for a start, so a view neither
 * keeps a workspace running nor wakes a stopped one.
 */
export async function sharedProject(
	db: Kysely<Database>,
	config: ApiConfig,
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<SharedScope | null> {
	const viewer = requireUser(request);
	const params = CourseSharedParam.safeParse(request.params);
	if (!params.success) {
		sendError(reply, 404, "NOT_FOUND", "Not found.");
		return null;
	}
	const { courseId, projectId } = params.data;

	const row = await db
		.selectFrom("project_shares")
		.innerJoin("projects", "projects.id", "project_shares.project_id")
		.innerJoin("workspaces", "workspaces.id", "projects.workspace_id")
		.select([
			"project_shares.id as share_id",
			"projects.slug",
			"projects.name",
			"projects.directory_id",
			"projects.workspace_id",
			"workspaces.owner_user_id",
			"workspaces.state",
			"workspaces.agent_address",
			"workspaces.agent_token",
		])
		.where("project_shares.project_id", "=", projectId)
		.where("project_shares.course_id", "=", courseId)
		.where("project_shares.ended_at", "is", null)
		.where("project_shares.ends_at", ">", sql<Date>`now()`)
		.where("projects.state", "=", "active")
		.executeTakeFirst();
	const allowed =
		row !== undefined &&
		(await teachesCourseAsInstructor(db, { userId: viewer.id, courseId })) &&
		(await ownerInCourse(db, { ownerId: row.owner_user_id, courseId }));
	if (!row || !allowed) {
		sendError(reply, 404, "NOT_FOUND", "Not found.");
		return null;
	}

	if (row.state !== "running") {
		sendError(reply, 409, "WORKSPACE_NOT_RUNNING", "The workspace is stopped");
		return null;
	}
	const agent = agentClientFor(row, config.AGENT_PORT);
	if (!agent) {
		sendError(reply, 503, "AGENT_UNAVAILABLE", "The workspace agent is not reachable.");
		return null;
	}

	return {
		agent: agent.forDirectory(row.directory_id),
		slug: row.slug,
		workspaceId: row.workspace_id,
		recordView: () =>
			recordView(db, {
				shareId: row.share_id,
				projectId,
				projectName: row.name,
				ownerId: row.owner_user_id,
				courseId,
				viewer: { id: viewer.id, displayName: viewer.displayName },
			}),
	};
}

/**
 * Note one read by an instructor. The first view of each share by each
 * instructor is audited and tells the student; later ones only move
 * `last_viewed_at`, at most once a minute (SPEC.md §24.11, ADR 0057).
 */
async function recordView(
	db: Kysely<Database>,
	view: {
		shareId: string;
		projectId: string;
		projectName: string;
		ownerId: string;
		courseId: string;
		viewer: { id: string; displayName: string };
	},
): Promise<void> {
	await db.transaction().execute(async (trx) => {
		const first = await trx
			.insertInto("project_share_views")
			.values({ share_id: view.shareId, viewer_user_id: view.viewer.id })
			.onConflict((oc) => oc.columns(["share_id", "viewer_user_id"]).doNothing())
			.returning("share_id")
			.executeTakeFirst();
		if (!first) {
			// A page polls several reads every few seconds; a minute is fine
			// enough for "last looked" and spares a write per read.
			await trx
				.updateTable("project_share_views")
				.set({ last_viewed_at: sql<string>`now()` })
				.where("share_id", "=", view.shareId)
				.where("viewer_user_id", "=", view.viewer.id)
				.where("last_viewed_at", "<", sql<Date>`now() - interval '1 minute'`)
				.execute();
			return;
		}
		// Ids only: no names or paths (ADR 0012).
		await recordAudit(trx, {
			actor: `user:${view.viewer.id}`,
			target: view.projectId,
			action: "project.share_viewed",
			result: "ok",
			metadata: { shareId: view.shareId, contextId: view.courseId },
		});
		await recordNotification(trx, view.ownerId, {
			tone: "neutral",
			title: SHARE_VIEWED_TITLE,
			body: `${view.viewer.displayName} opened ${view.projectName}.`,
		});
	});
}
