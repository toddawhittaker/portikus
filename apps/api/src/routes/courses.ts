import { requireUser } from "@portikus/auth";
import {
	type CourseCloseResponse,
	type CourseMember,
	CourseMemberRole,
	type CourseMembersResponse,
	type CourseProfileResponse,
	type CoursesResponse,
	SetCourseProfileRequest,
	WorkspaceState,
} from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { setCourseClosed } from "../courses/close.js";
import { courseListItem } from "../courses/list-item.js";
import { taughtCourseId, teachesCourse } from "../courses/membership.js";
import { setCourseProfile } from "../courses/profile.js";
import { liftRemoval, removedMembers } from "../courses/removals.js";
import {
	courseRoster,
	membershipSubjects,
	selectRosterCourse,
} from "../courses/roster.js";
import type { ServerDeps } from "../deps.js";
import { CourseMemberParam, parseOr400, sendError } from "../http.js";
import type { BridgeForwards } from "../preview/bridge.js";

/**
 * The Course page. Only a course's instructors see it; for anyone else it
 * does not exist. No email, subject or workspace id ever leaves here; the
 * member's user id does, so an instructor can remove them or lift a
 * removal. People on the LMS roster who never launched show as not started
 * (ADR 0058).
 */
export function registerCourseRoutes(
	app: FastifyInstance,
	{ db, lti, bridge }: ServerDeps & { bridge: BridgeForwards },
): void {
	app.get("/courses", async (request, reply) => {
		const user = requireUser(request);
		const rows = await db
			.selectFrom("lti_memberships")
			.innerJoin("lti_contexts", "lti_contexts.id", "lti_memberships.context_id")
			.select([
				"lti_contexts.id",
				"lti_contexts.title",
				"lti_contexts.platform_name",
				"lti_contexts.profile",
				"lti_contexts.closed_at",
			])
			.where("lti_memberships.user_id", "=", user.id)
			.where("lti_memberships.role", "=", "instructor")
			.orderBy("lti_contexts.title")
			.execute();
		const body: CoursesResponse = rows.map(courseListItem);
		return reply.send(body);
	});

	/** The `:courseId` and `:userId` of a request whose caller teaches that course, or null. */
	async function taughtCourseMember(
		request: FastifyRequest,
	): Promise<{ courseId: string; userId: string } | null> {
		const user = requireUser(request);
		const params = CourseMemberParam.safeParse(request.params);
		if (!params.success) return null;
		const { courseId } = params.data;
		return (await teachesCourse(db, { userId: user.id, courseId }))
			? params.data
			: null;
	}

	/** Close or reopen a course the caller teaches (SPEC.md section 5.2). */
	async function closeOrReopen(
		request: FastifyRequest,
		reply: FastifyReply,
		closed: boolean,
	) {
		const user = requireUser(request);
		const courseId = await taughtCourseId(db, request);
		if (!courseId) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const updated = await setCourseClosed(
			db,
			{ courseId, closed, actorUserId: user.id },
			bridge,
		);
		if (!updated) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const out: CourseCloseResponse = updated;
		return reply.send(out);
	}

	app.post("/courses/:courseId/close", (request, reply) =>
		closeOrReopen(request, reply, true),
	);
	app.post("/courses/:courseId/reopen", (request, reply) =>
		closeOrReopen(request, reply, false),
	);

	// The one write an instructor has on the Course page; an administrator
	// uses PUT /admin/courses/:courseId/profile (SPEC.md §8.7).
	app.put("/courses/:courseId/profile", async (request, reply) => {
		const user = requireUser(request);
		const courseId = await taughtCourseId(db, request);
		if (!courseId) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const body = parseOr400(SetCourseProfileRequest, request.body ?? {}, reply);
		if (!body) return reply;
		const updated = await setCourseProfile(db, {
			courseId,
			profile: body.profile,
			actorUserId: user.id,
		});
		if (!updated) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const out: CourseProfileResponse = updated;
		return reply.send(out);
	});

	app.get("/courses/:courseId/members", async (request, reply) => {
		const courseId = await taughtCourseId(db, request);
		if (!courseId) return sendError(reply, 404, "NOT_FOUND", "Not found.");

		const course = await selectRosterCourse(db, courseId)
			.select(["title", "platform_name", "closed_at"])
			.executeTakeFirstOrThrow();
		const active = await db
			.selectFrom("lti_memberships")
			.innerJoin("users", "users.id", "lti_memberships.user_id")
			.leftJoin("workspaces", "workspaces.owner_user_id", "users.id")
			.select([
				"users.id",
				"users.display_name",
				"lti_memberships.role",
				"lti_memberships.last_launch_at",
				"workspaces.state",
			])
			.where("lti_memberships.context_id", "=", courseId)
			.execute();
		// Someone who launched since the last sync is a member now, not a roster
		// row, and someone removed shows as removed.
		const launched = new Set(
			(await membershipSubjects(db, courseId, course.platform_issuer)).flatMap(
				(membership) => membership.subjects,
			),
		);
		const rosterOnly = await db
			.selectFrom("lti_roster_members")
			.select(["subject", "display_name", "role"])
			.where("context_id", "=", courseId)
			.execute();
		const activeIds = new Set(active.map((row) => row.id));
		const removed = (await removedMembers(db, courseId, course.platform_issuer)).filter(
			(row) => !row.userIds.some((id) => activeIds.has(id)),
		);
		for (const row of removed)
			for (const subject of row.subjects) launched.add(subject);

		const members: CourseMember[] = [
			...active.map(
				(row): CourseMember => ({
					status: "active",
					userId: row.id,
					displayName: row.display_name,
					role: CourseMemberRole.parse(row.role),
					lastLaunchAt: new Date(row.last_launch_at).toISOString(),
					workspaceState: row.state === null ? null : WorkspaceState.parse(row.state),
				}),
			),
			...rosterOnly
				.filter((row) => !launched.has(row.subject))
				.map(
					(row): CourseMember => ({
						status: "not_started",
						userId: null,
						displayName: row.display_name,
						role: CourseMemberRole.parse(row.role),
						lastLaunchAt: null,
						workspaceState: null,
					}),
				),
			...removed.map(
				(row): CourseMember => ({
					status: "removed",
					userId: row.userId,
					displayName: row.displayName,
					role: "student",
					lastLaunchAt: null,
					workspaceState: null,
					removedAt: row.removedAt,
				}),
			),
		];
		members.sort(
			(a, b) =>
				a.role.localeCompare(b.role) || a.displayName.localeCompare(b.displayName),
		);

		const body: CourseMembersResponse = {
			course: {
				id: courseId,
				title: course.title,
				platformName: course.platform_name,
				closedAt:
					course.closed_at === null ? null : new Date(course.closed_at).toISOString(),
			},
			roster: courseRoster(lti, course),
			members,
		};
		return reply.send(body);
	});

	// Deletes one membership row and marks the removal, so a relaunch from
	// the LMS does not add it back until the removal is lifted (SPEC.md 5.2).
	app.post("/courses/:courseId/members/:userId/remove", async (request, reply) => {
		const user = requireUser(request);
		const member = await taughtCourseMember(request);
		if (!member) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const { courseId, userId } = member;
		if (userId === user.id) {
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"You cannot remove yourself from a course.",
			);
		}

		const removed = await db.transaction().execute(async (trx) => {
			// The course row first: a launch holds it from its removal check to
			// its membership write, so the two run one after the other and a
			// launch in flight cannot put the membership back (SPEC.md 5.2).
			await trx
				.selectFrom("lti_contexts")
				.select("id")
				.where("id", "=", courseId)
				.forUpdate()
				.execute();
			// Only students are removed; an instructor's membership is the LMS's to change.
			const target = await trx
				.selectFrom("lti_memberships")
				.select("role")
				.where("context_id", "=", courseId)
				.where("user_id", "=", userId)
				.forUpdate()
				.executeTakeFirst();
			if (!target) return "not_found";
			if (target.role !== "student") return "instructor";
			await trx
				.deleteFrom("lti_memberships")
				.where("context_id", "=", courseId)
				.where("user_id", "=", userId)
				.execute();
			await trx
				.insertInto("lti_membership_removals")
				.values({ context_id: courseId, user_id: userId, removed_by: user.id })
				.onConflict((oc) => oc.columns(["context_id", "user_id"]).doNothing())
				.execute();
			// Ids only: no names, emails or subjects (ADR 0012).
			await recordAudit(trx, {
				actor: `user:${user.id}`,
				target: userId,
				action: "course.member_removed",
				result: "ok",
				metadata: {
					contextId: courseId,
				},
			});
			return "removed";
		});
		if (removed === "not_found")
			return sendError(reply, 404, "NOT_FOUND", "Not found.");
		if (removed === "instructor") {
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"Only students can be removed from a course. Instructors are managed in the LMS.",
			);
		}
		return reply.send({});
	});

	// The student's next launch adds them back (SPEC.md section 5.2).
	app.post("/courses/:courseId/members/:userId/lift", async (request, reply) => {
		const user = requireUser(request);
		const member = await taughtCourseMember(request);
		if (!member) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		await liftRemoval(db, { ...member, actorUserId: user.id });
		return reply.send({});
	});
}
