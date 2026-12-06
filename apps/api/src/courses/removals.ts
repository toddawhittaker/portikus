import { courseIssuer } from "@portikus/auth";
import type { CourseRemoval } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { Kysely } from "kysely";

/** A removed student and the LMS subjects that name them, so the roster can leave them out. */
export interface RemovedMember extends CourseRemoval {
	subjects: string[];
}

/**
 * The students an instructor removed from the course, newest first, with
 * their course-account subjects as `membershipSubjects` finds them (ADR 0058).
 */
export async function removedMembers(
	db: Kysely<Database>,
	courseId: string,
	platformIssuer: string,
): Promise<RemovedMember[]> {
	const ltiIssuer = courseIssuer(platformIssuer);
	const rows = await db
		.selectFrom("lti_membership_removals as r")
		.innerJoin("users as u", "u.id", "r.user_id")
		.leftJoin("account_links as al", (join) =>
			join
				.onRef("al.user_id", "=", "r.user_id")
				.on("al.platform_issuer", "=", platformIssuer),
		)
		.leftJoin("users as cu", (join) =>
			join
				.onRef("cu.id", "=", "al.course_user_id")
				.on("cu.oidc_issuer", "=", ltiIssuer),
		)
		.select([
			"r.user_id",
			"r.removed_at",
			"u.display_name",
			"u.oidc_issuer",
			"u.oidc_subject",
			"cu.oidc_subject as linked_subject",
		])
		.where("r.context_id", "=", courseId)
		.orderBy("r.removed_at", "desc")
		.orderBy("r.user_id")
		.execute();
	return rows.map((row) => {
		const subjects: string[] = [];
		if (row.oidc_issuer === ltiIssuer) subjects.push(row.oidc_subject);
		if (row.linked_subject !== null) subjects.push(row.linked_subject);
		return {
			userId: row.user_id,
			displayName: row.display_name,
			removedAt: new Date(row.removed_at).toISOString(),
			subjects,
		};
	});
}

/**
 * Lift a removal so the student's next launch adds them back (SPEC.md section
 * 5.2). Lifting what is not there changes nothing and writes no audit row.
 */
export async function liftRemoval(
	db: Kysely<Database>,
	lift: { courseId: string; userId: string; actorUserId: string },
): Promise<void> {
	await db.transaction().execute(async (trx) => {
		const lifted = await trx
			.deleteFrom("lti_membership_removals")
			.where("context_id", "=", lift.courseId)
			.where("user_id", "=", lift.userId)
			.returning("user_id")
			.executeTakeFirst();
		if (!lifted) return;
		// Ids only (ADR 0012).
		await recordAudit(trx, {
			actor: `user:${lift.actorUserId}`,
			target: lift.userId,
			action: "course.removal_lifted",
			result: "ok",
			metadata: { contextId: lift.courseId },
		});
	});
}
