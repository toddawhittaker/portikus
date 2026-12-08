import { courseIssuer, isCourseIssuer } from "@portikus/auth";
import type { CourseRemoval } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { type Kysely, sql } from "kysely";

/** A removed student and the LMS subjects that name them, so the roster can leave them out. */
export interface RemovedMember extends CourseRemoval {
	subjects: string[];
	/** Every account whose removal this entry stands for; lifting it clears them all. */
	userIds: string[];
}

interface RemovalRow {
	user_id: string;
	/** The exact removal stamp and remover as text, so microseconds count. */
	mark: string;
	removed_at: Date;
	display_name: string;
	oidc_issuer: string;
	oidc_subject: string;
	linked_subject: string | null;
}

/**
 * Unlinking copies the SSO account's removal to the course account with the
 * same stamp and remover (SPEC.md section 5.2), and a remove writes one row
 * per transaction, so a pair with one mark, one the course account of this
 * platform and the other an account that is not a course account, is one
 * person removed once. Anything else stays one entry per row.
 */
export function groupRemovals<Row extends { mark: string; oidc_issuer: string }>(
	rows: Row[],
	ltiIssuer: string,
): Row[][] {
	const byMark = new Map<string, Row[]>();
	for (const row of rows) {
		const group = byMark.get(row.mark);
		if (group) group.push(row);
		else byMark.set(row.mark, [row]);
	}
	const groups: Row[][] = [];
	const seen = new Set<string>();
	for (const row of rows) {
		if (seen.has(row.mark)) continue;
		seen.add(row.mark);
		const group = byMark.get(row.mark) ?? [row];
		const course = group.filter((r) => r.oidc_issuer === ltiIssuer);
		const other = group.filter((r) => !isCourseIssuer(r.oidc_issuer));
		if (group.length === 2 && course.length === 1 && other.length === 1) {
			// The course account first: its name is the one the LMS shows.
			groups.push([...course, ...other]);
		} else {
			for (const one of group) groups.push([one]);
		}
	}
	return groups;
}

async function removalRows(
	db: Kysely<Database>,
	courseId: string,
	platformIssuer: string,
): Promise<RemovalRow[]> {
	const ltiIssuer = courseIssuer(platformIssuer);
	return db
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
			sql<string>`r.removed_at::text || '/' || coalesce(r.removed_by::text, '')`.as(
				"mark",
			),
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
}

/**
 * The students an instructor removed from the course, newest first, with
 * their course-account subjects as `membershipSubjects` finds them (ADR 0058).
 * A person removed under both accounts of an unlinked pair is one entry.
 */
export async function removedMembers(
	db: Kysely<Database>,
	courseId: string,
	platformIssuer: string,
): Promise<RemovedMember[]> {
	const ltiIssuer = courseIssuer(platformIssuer);
	const rows = await removalRows(db, courseId, platformIssuer);
	return groupRemovals(rows, ltiIssuer).map((group) => {
		const [first] = group as [RemovalRow, ...RemovalRow[]];
		const subjects: string[] = [];
		for (const row of group) {
			if (row.oidc_issuer === ltiIssuer) subjects.push(row.oidc_subject);
			if (row.linked_subject !== null) subjects.push(row.linked_subject);
		}
		return {
			userId: first.user_id,
			displayName: first.display_name,
			removedAt: new Date(first.removed_at).toISOString(),
			subjects,
			userIds: group.map((row) => row.user_id),
		};
	});
}

/**
 * Lift a removal so the student's next launch adds them back (SPEC.md section
 * 5.2), with every account grouped with it, as one audited action. Lifting
 * what is not there changes nothing and writes no audit row.
 */
export async function liftRemoval(
	db: Kysely<Database>,
	lift: { courseId: string; userId: string; actorUserId: string },
): Promise<void> {
	await db.transaction().execute(async (trx) => {
		const course = await trx
			.selectFrom("lti_contexts")
			.select("platform_issuer")
			.where("id", "=", lift.courseId)
			.executeTakeFirst();
		if (!course) return;
		const removed = await removedMembers(trx, lift.courseId, course.platform_issuer);
		const userIds = removed.find((entry) => entry.userIds.includes(lift.userId))
			?.userIds ?? [lift.userId];
		const lifted = await trx
			.deleteFrom("lti_membership_removals")
			.where("context_id", "=", lift.courseId)
			.where("user_id", "in", userIds)
			.returning("user_id")
			.execute();
		const ids = lifted.map((row) => row.user_id).sort();
		const target = ids.includes(lift.userId) ? lift.userId : ids[0];
		if (target === undefined) return;
		const others = ids.filter((id) => id !== target);
		// Ids only (ADR 0012).
		await recordAudit(trx, {
			actor: `user:${lift.actorUserId}`,
			target,
			action: "course.removal_lifted",
			result: "ok",
			metadata: {
				contextId: lift.courseId,
				...(others.length > 0 ? { alsoLifted: others } : {}),
			},
		});
	});
}
