import type { CourseCloseResponse } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { type Kysely, sql } from "kysely";
import {
	closeEndedLiveHelp,
	type EndedLiveHelp,
	endCourseLiveHelp,
} from "../live-help/sessions.js";
import type { BridgeForwards } from "../preview/bridge.js";

/**
 * Close or reopen a course for an instructor of it or an administrator
 * (SPEC.md section 5.2). Closing ends the course's open live help; its helper
 * sockets close only once the close is committed. Asking for the state the
 * course is already in changes nothing and writes no audit row. Null when
 * there is no such course.
 */
export async function setCourseClosed(
	db: Kysely<Database>,
	change: { courseId: string; closed: boolean; actorUserId: string },
	bridge: BridgeForwards,
): Promise<CourseCloseResponse | null> {
	const actor = `user:${change.actorUserId}`;
	let ended: EndedLiveHelp | null = null;
	const closedAt = await db.transaction().execute(async (trx) => {
		// The row lock orders this against a share or live help start, which share-locks it.
		const course = await trx
			.selectFrom("lti_contexts")
			.select("closed_at")
			.where("id", "=", change.courseId)
			.forUpdate()
			.executeTakeFirst();
		if (!course) return undefined;
		if ((course.closed_at !== null) === change.closed) return course.closed_at;
		// The daily sync skips a closed course, so its failed days are no longer consecutive.
		const updated = await trx
			.updateTable("lti_contexts")
			.set(
				change.closed
					? {
							closed_at: sql<string>`now()`,
							closed_by: change.actorUserId,
							roster_failed_days: 0,
						}
					: { closed_at: null, closed_by: null, roster_failed_days: 0 },
			)
			.where("id", "=", change.courseId)
			.returning("closed_at")
			.executeTakeFirstOrThrow();
		// Ids only (ADR 0012).
		await recordAudit(trx, {
			actor,
			target: change.courseId,
			action: change.closed ? "course.closed" : "course.reopened",
			result: "ok",
			metadata: {},
		});
		if (change.closed) {
			ended = await endCourseLiveHelp(trx, { courseId: change.courseId, actor });
		}
		return updated.closed_at;
	});
	if (closedAt === undefined) return null;
	if (ended) await closeEndedLiveHelp(ended, bridge);
	return {
		id: change.courseId,
		closedAt: closedAt === null ? null : new Date(closedAt).toISOString(),
	};
}
