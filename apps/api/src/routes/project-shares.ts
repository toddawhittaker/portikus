import { requireUser } from "@portikus/auth";
import {
	type ProjectShareStatus,
	SHARE_DURATION_HOURS,
	StartProjectShareRequest,
} from "@portikus/contracts";
import { type Database, isUniqueViolation, recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type Kysely, sql } from "kysely";
import type { ServerDeps } from "../deps.js";
import { ProjectParam, parseOr400, sendError } from "../http.js";
import { lockActiveProject } from "../workspaces/project-lock.js";
import {
	ownedProject,
	ownedScope,
	type ProjectRow,
} from "../workspaces/project-scope.js";
import { closeExpired, shareCourses, stopShare } from "../workspaces/project-share.js";

/**
 * The open, unexpired share of a project and its course, who has looked,
 * earliest first, and the courses a share may go to.
 */
async function shareStatus(
	db: Kysely<Database>,
	projectId: string,
	ownerId: string,
): Promise<ProjectShareStatus> {
	const audience = (await shareCourses(db, ownerId)).open;
	const share = await db
		.selectFrom("project_shares")
		.innerJoin("lti_contexts", "lti_contexts.id", "project_shares.course_id")
		.select([
			"project_shares.id",
			"lti_contexts.id as course_id",
			"lti_contexts.title",
			"project_shares.started_at",
			"project_shares.ends_at",
		])
		.where("project_shares.project_id", "=", projectId)
		.where("project_shares.ended_at", "is", null)
		.where("project_shares.ends_at", ">", sql<Date>`now()`)
		.executeTakeFirst();
	if (!share) return { share: null, viewers: [], audience };
	const viewers = await db
		.selectFrom("project_share_views")
		.innerJoin("users", "users.id", "project_share_views.viewer_user_id")
		.select([
			"users.display_name",
			"project_share_views.first_viewed_at",
			"project_share_views.last_viewed_at",
		])
		.where("project_share_views.share_id", "=", share.id)
		.orderBy("project_share_views.first_viewed_at")
		.execute();
	return {
		share: {
			id: share.id,
			courseId: share.course_id,
			courseTitle: share.title,
			startedAt: new Date(share.started_at).toISOString(),
			endsAt: new Date(share.ends_at).toISOString(),
		},
		viewers: viewers.map((row) => ({
			displayName: row.display_name,
			firstViewedAt: new Date(row.first_viewed_at).toISOString(),
			lastViewedAt: new Date(row.last_viewed_at).toISOString(),
		})),
		audience,
	};
}

/**
 * A student starts, reads and stops the read-only share of one project with
 * the instructors of one of their courses (SPEC.md §5.2, ADR 0057). Only the owner
 * reaches these; an administrator or instructor gets the owner routes' 404.
 */
export function registerProjectShareRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db, config } = deps;

	/** The owner's project, or null after answering. */
	async function ownProject(
		request: FastifyRequest,
		reply: FastifyReply,
	): Promise<ProjectRow | null> {
		const params = ProjectParam.safeParse(request.params);
		if (!params.success) {
			sendError(reply, 400, "VALIDATION_FAILED", params.error.message);
			return null;
		}
		const scope = await ownedScope(db, config, request, reply);
		if (!scope) return null;
		return ownedProject(db, scope.workspaceId, params.data.pid, reply);
	}

	app.get("/workspaces/:id/projects/:pid/share", async (request, reply) => {
		const user = requireUser(request);
		const project = await ownProject(request, reply);
		if (!project) return;
		return shareStatus(db, project.id, user.id);
	});

	/**
	 * The course a start names, or the owner's only open course, or null
	 * after answering: it must be an open course the owner belongs to.
	 */
	async function chosenCourse(
		ownerId: string,
		requested: string | undefined,
		reply: FastifyReply,
	): Promise<string | null> {
		const { open, closed } = await shareCourses(db, ownerId);
		if (requested === undefined) {
			const only = open.length === 1 ? open[0] : undefined;
			if (only) return only.courseId;
			sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				open.length === 0
					? "You are not in an open course, so there is nobody to share with."
					: "Choose the course to share with.",
			);
			return null;
		}
		if (open.some((course) => course.courseId === requested)) return requested;
		if (closed.has(requested)) {
			sendError(reply, 409, "COURSE_CLOSED", "That course is closed.");
		} else {
			sendError(reply, 400, "VALIDATION_FAILED", "That is not one of your courses.");
		}
		return null;
	}

	// Starting again for the same course while a share is open keeps that
	// share as it is; another course waits until it is stopped.
	app.post("/workspaces/:id/projects/:pid/share", async (request, reply) => {
		const user = requireUser(request);
		const project = await ownProject(request, reply);
		if (!project) return;
		const body = parseOr400(StartProjectShareRequest, request.body ?? {}, reply);
		if (!body) return reply;
		const archived = () =>
			sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"An archived project cannot be shared.",
			);
		if (project.state !== "active") return archived();
		const courseId = await chosenCourse(user.id, body.courseId, reply);
		if (!courseId) return;
		type Outcome = "ok" | "archived" | "closed" | "other_course";
		let outcome: Outcome = "ok";
		try {
			outcome = await db.transaction().execute(async (trx): Promise<Outcome> => {
				if (!(await lockActiveProject(trx, project.id))) return "archived";
				const course = await trx
					.selectFrom("lti_contexts")
					.select("closed_at")
					.where("id", "=", courseId)
					.forShare()
					.executeTakeFirst();
				if (!course || course.closed_at !== null) return "closed";
				await closeExpired(trx, project.id);
				const open = await trx
					.selectFrom("project_shares")
					.select("course_id")
					.where("project_id", "=", project.id)
					.where("ended_at", "is", null)
					.executeTakeFirst();
				if (open) return open.course_id === courseId ? "ok" : "other_course";
				// The database clock, the one every expiry check compares with.
				const share = await trx
					.insertInto("project_shares")
					.values({
						project_id: project.id,
						course_id: courseId,
						ends_at: sql<string>`now() + make_interval(hours => ${SHARE_DURATION_HOURS})`,
					})
					.returning("id")
					.executeTakeFirstOrThrow();
				await recordAudit(trx, {
					actor: `user:${user.id}`,
					target: project.id,
					action: "project.share_started",
					result: "ok",
					metadata: { shareId: share.id, contextId: courseId },
				});
				return "ok";
			});
		} catch (error) {
			// A second start that raced this one already opened the share;
			// only one for the same course counts as this start's.
			if (!isUniqueViolation(error, "project_shares_one_open")) throw error;
			const open = await db
				.selectFrom("project_shares")
				.select("course_id")
				.where("project_id", "=", project.id)
				.where("ended_at", "is", null)
				.executeTakeFirst();
			if (open && open.course_id !== courseId) outcome = "other_course";
		}
		if (outcome === "archived") return archived();
		if (outcome === "closed") {
			return sendError(reply, 409, "COURSE_CLOSED", "That course is closed.");
		}
		if (outcome === "other_course") {
			return sendError(
				reply,
				409,
				"VALIDATION_FAILED",
				"This project is already shared with another course. Stop that share first.",
			);
		}
		return shareStatus(db, project.id, user.id);
	});

	app.post("/workspaces/:id/projects/:pid/share/stop", async (request, reply) => {
		const user = requireUser(request);
		const project = await ownProject(request, reply);
		if (!project) return;
		await db.transaction().execute((trx) =>
			stopShare(trx, {
				projectId: project.id,
				actor: `user:${user.id}`,
				reason: "stopped",
			}),
		);
		return shareStatus(db, project.id, user.id);
	});
}
