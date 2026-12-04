import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import { revokeAccountEmailTokens } from "../account-email/tokens.js";

/**
 * End every platform and preview session of an account, except the one
 * whose ID is `keepSessionId`, when given.
 */
async function endSessions(
	trx: Kysely<Database>,
	id: string,
	keepSessionId?: string,
): Promise<void> {
	let sessions = trx.deleteFrom("sessions").where("user_id", "=", id);
	let previews = trx
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("user_id", "=", id)
		.where("revoked_at", "is", null);
	if (keepSessionId !== undefined) {
		sessions = sessions.where("id", "<>", keepSessionId);
		previews = previews.where("session_id", "<>", keepSessionId);
	}
	await sessions.execute();
	await previews.execute();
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
	await endSessions(trx, userId, keepSessionId);
}
