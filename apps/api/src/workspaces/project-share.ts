import type { ShareAudienceCourse } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { type Kysely, type RawBuilder, type SqlBool, sql } from "kysely";
import { shareAudience } from "../courses/membership.js";

/**
 * Close a share past its end time. The one-open-share index still counts it
 * until `ended_at` is set (migration 0042).
 */
export async function closeExpired(
	db: Kysely<Database>,
	projectId: string,
): Promise<void> {
	await db
		.updateTable("project_shares")
		.set({ ended_at: sql<string>`ends_at` })
		.where("project_id", "=", projectId)
		.where("ended_at", "is", null)
		.where("ends_at", "<=", sql<Date>`now()`)
		.execute();
}

/**
 * End a project's live share, if it has one, and audit why: the owner
 * stopped it, or archived the project (SPEC.md §5.2, ADR 0057). A share that
 * already ran out ended on its own and is not audited again.
 */
export async function stopShare(
	db: Kysely<Database>,
	stop: { projectId: string; actor: string; reason: "stopped" | "archived" },
): Promise<void> {
	await closeExpired(db, stop.projectId);
	const stopped = await db
		.updateTable("project_shares")
		.set({ ended_at: sql<string>`now()` })
		.where("project_id", "=", stop.projectId)
		.where("ended_at", "is", null)
		.returning("id")
		.executeTakeFirst();
	if (!stopped) return;
	await recordAudit(db, {
		actor: stop.actor,
		target: stop.projectId,
		action: "project.share_stopped",
		result: "ok",
		metadata: { shareId: stopped.id, reason: stop.reason },
	});
}

/** When each of these projects' open, unexpired share ends, by project id. */
export async function sharedUntil(
	db: Kysely<Database>,
	projectIds: readonly string[],
): Promise<Map<string, string>> {
	if (projectIds.length === 0) return new Map();
	const rows = await db
		.selectFrom("project_shares")
		.select(["project_id", "ends_at"])
		.where("project_id", "in", projectIds)
		.where("ended_at", "is", null)
		.where("ends_at", ">", sql<Date>`now()`)
		.execute();
	return new Map(
		rows.map((row) => [row.project_id, new Date(row.ends_at).toISOString()]),
	);
}

/** The owner's courses a share may go to, by title, and the closed ones they are also in. */
export async function shareCourses(
	db: Kysely<Database>,
	ownerId: string,
): Promise<{ open: ShareAudienceCourse[]; closed: Set<string> }> {
	// After linking, memberships live on the account a session belongs to (ADR 0026).
	const open = [...(await shareAudience(db, ownerId))].sort(
		(a, b) =>
			a.courseTitle.localeCompare(b.courseTitle) ||
			a.courseId.localeCompare(b.courseId),
	);
	// The audience lists open courses only; the closed ones come from the memberships.
	const closedRows = await db
		.selectFrom("lti_memberships")
		.innerJoin("lti_contexts", "lti_contexts.id", "lti_memberships.context_id")
		.select("lti_contexts.id")
		.where("lti_memberships.user_id", "=", ownerId)
		.where("lti_contexts.closed_at", "is not", null)
		.execute();
	const closed = new Set(closedRows.map((row) => row.id));
	return { open, closed };
}

/** True when the owner is in the course. `owner` is a user id or a reference to one in the surrounding query. */
export function ownerInCourseSql(
	owner: string | RawBuilder<string>,
	courseId: string,
): RawBuilder<SqlBool> {
	return sql<SqlBool>`exists (
		select 1 from lti_memberships m
		where m.context_id = ${courseId}
			and m.user_id = ${owner}
	)`;
}

/** `ownerInCourseSql` for one owner. */
export async function ownerInCourse(
	db: Kysely<Database>,
	{ ownerId, courseId }: { ownerId: string; courseId: string },
): Promise<boolean> {
	const row = await db
		.selectNoFrom(ownerInCourseSql(ownerId, courseId).as("member"))
		.executeTakeFirstOrThrow();
	return row.member === true;
}
