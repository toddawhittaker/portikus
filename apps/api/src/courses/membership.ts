import { requireUser } from "@portikus/auth";
import type { LiveHelpAudienceCourse, ShareAudienceCourse } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyRequest } from "fastify";
import { type Expression, expressionBuilder, type Kysely, sql } from "kysely";
import { CourseParam } from "../http.js";

/** True when the user holds an instructor membership in the course (ADR 0025). */
export async function teachesCourse(
	db: Kysely<Database>,
	{ userId, courseId }: { userId: string; courseId: string },
): Promise<boolean> {
	const row = await db
		.selectFrom("lti_memberships")
		.select("user_id")
		.where("context_id", "=", courseId)
		.where("user_id", "=", userId)
		.where("role", "=", "instructor")
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * `teachesCourse` for an account that is not an administrator, which share
 * and live help routes require: an administrator gets their 404 even with a
 * teaching membership (SPEC.md §5.2, ADR 0063).
 */
export async function teachesCourseAsInstructor(
	db: Kysely<Database>,
	{ userId, courseId }: { userId: string; courseId: string },
): Promise<boolean> {
	const row = await db
		.selectFrom("lti_memberships")
		.innerJoin("users", "users.id", "lti_memberships.user_id")
		.select("lti_memberships.user_id")
		.where("lti_memberships.context_id", "=", courseId)
		.where("lti_memberships.user_id", "=", userId)
		.where("lti_memberships.role", "=", "instructor")
		.where("users.role", "<>", "administrator")
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * True when the instructor teaches the course, is not an administrator, and
 * the member holds any membership in it: the only way an instructor may see
 * a student's shared project or usage, or help live (SPEC.md §5.2, ADR 0057).
 * Each id is a value or a column of the enclosing query, so a batch check
 * uses the same rule as `sharesCourseWith`.
 */
export function sharesCourse(ids: {
	instructorId: Expression<string | null>;
	memberId: Expression<string | null>;
	courseId: Expression<string | null>;
}) {
	const eb = expressionBuilder<Database, never>();
	return eb.exists(
		eb
			.selectFrom("lti_memberships as teacher")
			.innerJoin("lti_memberships as member", "member.context_id", "teacher.context_id")
			.innerJoin("users as staff", "staff.id", "teacher.user_id")
			.select("member.user_id")
			.where("teacher.context_id", "=", ids.courseId)
			.where("teacher.user_id", "=", ids.instructorId)
			.where("teacher.role", "=", "instructor")
			.where("staff.role", "<>", "administrator")
			.where("member.user_id", "=", ids.memberId),
	);
}

/** `sharesCourse` for one instructor, member and course. */
export async function sharesCourseWith(
	db: Kysely<Database>,
	{
		instructorId,
		memberId,
		courseId,
	}: { instructorId: string; memberId: string; courseId: string },
): Promise<boolean> {
	const row = await db
		.selectNoFrom(
			sharesCourse({
				instructorId: sql.val(instructorId),
				memberId: sql.val(memberId),
				courseId: sql.val(courseId),
			})
				.$castTo<boolean>()
				.as("linked"),
		)
		.executeTakeFirstOrThrow();
	return row.linked;
}

/**
 * Every open course the user belongs to, by title, with the names of its other
 * instructors: exactly who `sharesCourseWith` lets see the user's shared
 * project (SPEC.md §5.2, ADR 0057).
 */
export async function shareAudience(
	db: Kysely<Database>,
	userId: string,
): Promise<ShareAudienceCourse[]> {
	const courses = await liveHelpAudience(db, userId);
	return courses.map((course) => ({
		courseId: course.courseId,
		courseTitle: course.courseTitle,
		instructors: course.instructors.map((one) => one.displayName),
	}));
}

/**
 * The same courses and instructors as `shareAudience`, with each
 * instructor's user id, which a live help start names (ADR 0063).
 * Administrators are left out, as `sharesCourseWith` leaves them out, and so
 * are closed courses, which take no new shares or live help (SPEC.md 5.2).
 */
export async function liveHelpAudience(
	db: Kysely<Database>,
	userId: string,
): Promise<LiveHelpAudienceCourse[]> {
	const rows = await db
		.selectFrom("lti_memberships as own")
		.innerJoin("lti_contexts", "lti_contexts.id", "own.context_id")
		.leftJoin("lti_memberships as teacher", (join) =>
			join
				.onRef("teacher.context_id", "=", "own.context_id")
				.on("teacher.role", "=", "instructor")
				.on("teacher.user_id", "!=", userId),
		)
		.leftJoin("users", (join) =>
			join
				.onRef("users.id", "=", "teacher.user_id")
				.on("users.role", "<>", "administrator"),
		)
		.select([
			"lti_contexts.id",
			"lti_contexts.title",
			"users.id as user_id",
			"users.display_name",
		])
		.where("own.user_id", "=", userId)
		.where("lti_contexts.closed_at", "is", null)
		.orderBy("lti_contexts.title")
		.orderBy("lti_contexts.id")
		.orderBy("users.display_name")
		.execute();
	const courses = new Map<string, LiveHelpAudienceCourse>();
	for (const row of rows) {
		let course = courses.get(row.id);
		if (!course) {
			course = { courseId: row.id, courseTitle: row.title, instructors: [] };
			courses.set(row.id, course);
		}
		if (row.user_id !== null && row.display_name !== null) {
			course.instructors.push({ userId: row.user_id, displayName: row.display_name });
		}
	}
	return [...courses.values()];
}

/**
 * The `:courseId` of a request whose caller teaches that course, or null:
 * for anyone else the course does not exist (ADR 0025).
 */
export async function taughtCourseId(
	db: Kysely<Database>,
	request: FastifyRequest,
): Promise<string | null> {
	const user = requireUser(request);
	const params = CourseParam.safeParse(request.params);
	if (!params.success) return null;
	const { courseId } = params.data;
	return (await teachesCourse(db, { userId: user.id, courseId })) ? courseId : null;
}
