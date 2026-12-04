import {
	type AuthOptions,
	hashSessionToken,
	loadSession,
	replaceSessionToken,
	sessionCookieName,
	sessionCookieOptions,
} from "@portikus/auth";
import type { Database } from "@portikus/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";

/**
 * A new session ID at sign-in's gates and at each step-up proof (SPEC.md
 * section 5.3). The ID changes in place, so the session's rows follow it,
 * and the old token stops working for HTTP requests and new upgrades.
 *
 * Sockets opened before the change re-check the session with the token
 * they were opened with. This process remembers where each replaced token
 * went, so only those re-checks and the assistant runner can follow it.
 */

interface Lineage {
	/** The session's newest token. */
	token: string;
	/** The session's ID before its first replacement; a stable key for in-memory state. */
	firstId: string;
	expiresAt: number;
}

/** Every replaced token, to the session it now belongs to. */
const byOldToken = new Map<string, Lineage>();
/** Each replaced session by its current ID. */
const byCurrentId = new Map<string, Lineage>();

function forgetEnded(now: number): void {
	for (const map of [byOldToken, byCurrentId]) {
		for (const [key, lineage] of map) {
			if (lineage.expiresAt <= now) map.delete(key);
		}
	}
}

/**
 * Give the request's session a new ID and set the new cookie. Later code
 * in the same request sees the new token. Returns false when the request
 * has no live session to replace.
 */
export async function rotateSession(
	db: Kysely<Database>,
	auth: AuthOptions,
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<boolean> {
	const old = request.sessionToken;
	if (!old) return false;
	const replaced = await replaceSessionToken(db, old);
	if (!replaced) return false;

	const now = Date.now();
	forgetEnded(now);
	const oldId = hashSessionToken(old);
	const lineage = byCurrentId.get(oldId) ?? {
		token: old,
		firstId: oldId,
		expiresAt: 0,
	};
	byCurrentId.delete(oldId);
	lineage.token = replaced.token;
	lineage.expiresAt = replaced.expiresAt.getTime();
	byOldToken.set(old, lineage);
	byCurrentId.set(hashSessionToken(replaced.token), lineage);

	request.sessionToken = replaced.token;
	reply.setCookie(sessionCookieName(auth), replaced.token, {
		...sessionCookieOptions(auth),
		expires: replaced.expiresAt,
	});
	return true;
}

/**
 * The newest token of the session this token was issued for. Only for a
 * socket that was opened with the token, or the runner acting for one;
 * every other lookup must use the token as presented.
 */
export function currentToken(token: string): string {
	return byOldToken.get(token)?.token ?? token;
}

/**
 * A key for in-memory state tied to one session that stays the same when
 * the session gets a new ID, such as a passkey challenge or a try count.
 */
export function stableSessionKey(sessionId: string): string {
	return byCurrentId.get(sessionId)?.firstId ?? sessionId;
}

/**
 * An open socket's re-check of the session it was opened with, following
 * any new ID. Counts as activity, so an open tab is never signed out for
 * idleness (SPEC.md section 5.3).
 */
export function loadOpenSession(
	db: Kysely<Database>,
	token: string,
): ReturnType<typeof loadSession> {
	return loadSession(db, currentToken(token));
}
