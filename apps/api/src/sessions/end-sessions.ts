import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import { revokeAccountEmailTokens } from "../account-email/tokens.js";

/** How many platform sessions were deleted and preview sessions revoked. */
export interface EndedSessions {
	sessions: number;
	previewSessions: number;
}

/** Whose sessions end: one account's, or everyone's, sparing `exceptSessionId`. */
export type EndSessionsScope =
	| {
			userId: string;
			/** Also the sessions launched through this account as a linked course account. */
			includeCourseLaunches?: boolean;
			exceptSessionId?: string;
	  }
	| { everyone: true; exceptSessionId: string };

/**
 * End the platform and preview sessions in `scope`. The previews are revoked
 * first, so the count is right: deleting a session deletes its previews.
 */
export async function endSessions(
	trx: Kysely<Database>,
	scope: EndSessionsScope,
): Promise<EndedSessions> {
	let previews = trx
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("revoked_at", "is", null);
	let sessions = trx.deleteFrom("sessions");
	if ("userId" in scope) {
		const { userId } = scope;
		previews = previews.where("user_id", "=", userId);
		sessions = scope.includeCourseLaunches
			? sessions.where((eb) =>
					eb.or([eb("user_id", "=", userId), eb("course_user_id", "=", userId)]),
				)
			: sessions.where("user_id", "=", userId);
	}
	if (scope.exceptSessionId !== undefined) {
		previews = previews.where("session_id", "<>", scope.exceptSessionId);
		sessions = sessions.where("id", "<>", scope.exceptSessionId);
	}
	const revoked = await previews.execute();
	const deleted = await sessions.execute();
	return {
		sessions: Number(deleted[0]?.numDeletedRows ?? 0),
		previewSessions: Number(revoked[0]?.numUpdatedRows ?? 0),
	};
}

/**
 * The clean-up after any change to an account's password, second factor or
 * email address (SPEC.md section 5.3): its outstanding emailed links stop
 * working and its sessions end, except the one that made the change.
 */
export async function credentialsChanged(
	trx: Kysely<Database>,
	userId: string,
	keepSessionId?: string,
): Promise<void> {
	await revokeAccountEmailTokens(trx, userId);
	await endSessions(trx, { userId, exceptSessionId: keepSessionId });
}
