import { requireRole, requireUser } from "@portikus/auth";
import {
	type AdminCoursesResponse,
	type CourseCloseResponse,
	type CourseProfileResponse,
	type CourseRemovalsResponse,
	SetCourseProfileRequest,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { setCourseClosed } from "../courses/close.js";
import { courseListItem } from "../courses/list-item.js";
import { setCourseProfile } from "../courses/profile.js";
import { liftRemoval, removedMembers } from "../courses/removals.js";
import type { ServerDeps } from "../deps.js";
import { CourseMemberParam, CourseParam, parseOr400, sendError } from "../http.js";
import type { BridgeForwards } from "../preview/bridge.js";

const adminOnly = { preHandler: requireRole("administrator") };

/**
 * The administrator's view of every course: its profile, closing and
 * reopening it, and its removed students (SPEC.md §5.2, §8.7, §20.1). Each
 * write calls the same function as the instructor's route.
 */
export function registerAdminCourseRoutes(
	app: FastifyInstance,
	{ db, bridge }: ServerDeps & { bridge: BridgeForwards },
): void {
	app.get("/admin/courses", adminOnly, async (_request, reply) => {
		const rows = await db
			.selectFrom("lti_contexts")
			.select(["id", "title", "platform_name", "profile", "closed_at"])
			.orderBy("title")
			.orderBy("id")
			.execute();
		const body: AdminCoursesResponse = rows.map(courseListItem);
		return reply.send(body);
	});

	app.put("/admin/courses/:courseId/profile", adminOnly, async (request, reply) => {
		const admin = requireUser(request);
		const params = CourseParam.safeParse(request.params);
		if (!params.success) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const body = parseOr400(SetCourseProfileRequest, request.body ?? {}, reply);
		if (!body) return reply;
		const updated = await setCourseProfile(db, {
			courseId: params.data.courseId,
			profile: body.profile,
			actorUserId: admin.id,
		});
		if (!updated) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const out: CourseProfileResponse = updated;
		return reply.send(out);
	});

	async function closeOrReopen(
		request: FastifyRequest,
		reply: FastifyReply,
		closed: boolean,
	) {
		const admin = requireUser(request);
		const params = CourseParam.safeParse(request.params);
		if (!params.success) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const updated = await setCourseClosed(
			db,
			{ courseId: params.data.courseId, closed, actorUserId: admin.id },
			bridge,
		);
		if (!updated) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const out: CourseCloseResponse = updated;
		return reply.send(out);
	}

	app.post("/admin/courses/:courseId/close", adminOnly, (request, reply) =>
		closeOrReopen(request, reply, true),
	);
	app.post("/admin/courses/:courseId/reopen", adminOnly, (request, reply) =>
		closeOrReopen(request, reply, false),
	);

	app.get("/admin/courses/:courseId/removals", adminOnly, async (request, reply) => {
		const params = CourseParam.safeParse(request.params);
		if (!params.success) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const course = await db
			.selectFrom("lti_contexts")
			.select("platform_issuer")
			.where("id", "=", params.data.courseId)
			.executeTakeFirst();
		if (!course) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const removed = await removedMembers(
			db,
			params.data.courseId,
			course.platform_issuer,
		);
		const body: CourseRemovalsResponse = removed.map((row) => ({
			userId: row.userId,
			displayName: row.displayName,
			removedAt: row.removedAt,
		}));
		return reply.send(body);
	});

	app.post(
		"/admin/courses/:courseId/members/:userId/lift",
		adminOnly,
		async (request, reply) => {
			const admin = requireUser(request);
			const params = CourseMemberParam.safeParse(request.params);
			if (!params.success) return sendError(reply, 404, "NOT_FOUND", "Not found.");
			const course = await db
				.selectFrom("lti_contexts")
				.select("id")
				.where("id", "=", params.data.courseId)
				.executeTakeFirst();
			if (!course) return sendError(reply, 404, "NOT_FOUND", "Not found.");
			await liftRemoval(db, { ...params.data, actorUserId: admin.id });
			return reply.send({});
		},
	);
}
