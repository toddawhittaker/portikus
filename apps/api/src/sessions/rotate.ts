import {
	type AuthOptions,
	hashSessionToken,
	loadSession,
	replaceSessionToken,
	SESSION_IDLE_SECONDS,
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
 * Terminal and workspace sockets opened before the change re-check the
 * session with the token they were opened with; this process remembers
 * where each replaced token went, so only those re-checks follow it. An
 * assistant socket acts with its token, so it is closed instead and the
 * browser reconnects with the new cookie.
 */

interface Lineage {
	/** The session's newest token. */
	token: string;
	/** The session's ID before its first replacement; a stable key for in-memory state. */
	firstId: string;
	expiresAt: number;
	lastUsedAt: number;
}

/** A lineage nobody followed for this long is forgotten, like an idle session. */
const LINEAGE_IDLE_MS = SESSION_IDLE_SECONDS * 1000;
const SWEEP_EVERY_MS = 60_000;

/** Every replaced token, to the session it now belongs to. */
const byOldToken = new Map<string, Lineage>();
/** Each replaced session by its current ID. */
const byCurrentId = new Map<string, Lineage>();
/** What to run when a token is replaced, by token. */
const onReplaced = new Map<string, Set<() => void>>();
let lastSweep = 0;

function ended(lineage: Lineage, now: number): boolean {
	return lineage.expiresAt <= now || now - lineage.lastUsedAt >= LINEAGE_IDLE_MS;
}

function sweep(now: number): void {
	if (now - lastSweep < SWEEP_EVERY_MS) return;
	lastSweep = now;
	for (const map of [byOldToken, byCurrentId]) {
		for (const [key, lineage] of map) {
			if (ended(lineage, now)) map.delete(key);
		}
	}
}

/** The live lineage under `key`, marked as used; an ended one is dropped. */
function follow(map: Map<string, Lineage>, key: string): Lineage | undefined {
	const now = Date.now();
	sweep(now);
	const lineage = map.get(key);
	if (!lineage) return undefined;
	if (ended(lineage, now)) {
		map.delete(key);
		return undefined;
	}
	lineage.lastUsedAt = now;
	return lineage;
}

/**
 * Give the request's session a new ID and set the new cookie. Later code
 * in the same request sees the new token. With `secondFactorPassed` the
 * same statement records a second-factor proof. Returns false when the
 * request has no live session to replace, so nothing was recorded.
 */
export async function rotateSession(
	db: Kysely<Database>,
	auth: AuthOptions,
	request: FastifyRequest,
	reply: FastifyReply,
	options: { secondFactorPassed?: boolean } = {},
): Promise<boolean> {
	const old = request.sessionToken;
	if (!old) return false;
	const replaced = await replaceSessionToken(db, old, options);
	if (!replaced) return false;

	const now = Date.now();
	lastSweep = 0;
	sweep(now);
	const oldId = hashSessionToken(old);
	const lineage = byCurrentId.get(oldId) ?? {
		token: old,
		firstId: oldId,
		expiresAt: 0,
		lastUsedAt: now,
	};
	byCurrentId.delete(oldId);
	lineage.token = replaced.token;
	lineage.expiresAt = replaced.expiresAt.getTime();
	lineage.lastUsedAt = now;
	byOldToken.set(old, lineage);
	byCurrentId.set(hashSessionToken(replaced.token), lineage);

	request.sessionToken = replaced.token;
	reply.setCookie(sessionCookieName(auth), replaced.token, {
		...sessionCookieOptions(auth),
		expires: replaced.expiresAt,
	});

	const waiting = onReplaced.get(old);
	onReplaced.delete(old);
	for (const run of waiting ?? []) run();
	return true;
}

/**
 * The newest token of the session this token was issued for. Only for a
 * terminal or workspace socket's re-check of the token it was opened with;
 * every other lookup, the assistant's included, uses the token as presented.
 */
export function currentToken(token: string): string {
	return follow(byOldToken, token)?.token ?? token;
}

/**
 * True when this token was replaced by a newer session ID lately. A request
 * still carrying it was sent before the browser got the new cookie, so it
 * is refused without deleting the cookie the browser now holds.
 */
export function isReplacedToken(token: string): boolean {
	return follow(byOldToken, token) !== undefined;
}

/**
 * Run `run` once when `token` is replaced, at once if it already was.
 * Returns a function that cancels it.
 */
export function whenReplaced(token: string, run: () => void): () => void {
	if (isReplacedToken(token)) {
		run();
		return () => {};
	}
	let waiting = onReplaced.get(token);
	if (!waiting) {
		waiting = new Set();
		onReplaced.set(token, waiting);
	}
	waiting.add(run);
	return () => {
		const now = onReplaced.get(token);
		now?.delete(run);
		if (now?.size === 0) onReplaced.delete(token);
	};
}

/**
 * A key for in-memory state tied to one session that stays the same when
 * the session gets a new ID, such as a passkey challenge or a try count.
 */
export function stableSessionKey(sessionId: string): string {
	return follow(byCurrentId, sessionId)?.firstId ?? sessionId;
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
