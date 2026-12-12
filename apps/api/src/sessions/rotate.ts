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

const SWEEP_EVERY_MS = 60_000;
/** How long after a new ID a sign-out with the replaced cookie still ends the session. */
const SIGN_OUT_FOLLOW_MS = 30_000;

/** Every replaced token, to the session it now belongs to. */
const byOldToken = new Map<string, Lineage>();
/** Each replaced session by its current ID. */
const byCurrentId = new Map<string, Lineage>();
/** When each replaced token was replaced, for sign-out's short window. */
const replacedAt = new Map<string, number>();
/** What to run when a token is replaced, by token. */
const onReplaced = new Map<string, Set<() => void>>();
let lastSweep = 0;

/** The last step queued for each session, by its ID before its first replacement. */
const queued = new Map<string, Promise<unknown>>();

/**
 * Run `step` after any new ID or ending already under way for this token's
 * session, so a sign-out never deletes an ID a new one has just replaced
 * (SPEC.md section 5.3).
 */
async function oneAtATime<T>(token: string, step: () => Promise<T>): Promise<T> {
	const key =
		follow(byOldToken, token)?.firstId ?? stableSessionKey(hashSessionToken(token));
	const mine = (queued.get(key) ?? Promise.resolve()).then(step, step);
	const settled = mine.catch(() => undefined);
	queued.set(key, settled);
	try {
		return await mine;
	} finally {
		if (queued.get(key) === settled) queued.delete(key);
	}
}

/** Past its session's end, or nobody followed it for as long as a session may idle. */
function ended(lineage: Lineage, now: number): boolean {
	return (
		lineage.expiresAt <= now || now - lineage.lastUsedAt >= SESSION_IDLE_SECONDS * 1000
	);
}

function sweep(now: number): void {
	if (now - lastSweep < SWEEP_EVERY_MS) return;
	lastSweep = now;
	for (const map of [byOldToken, byCurrentId]) {
		for (const [key, lineage] of map) {
			if (ended(lineage, now)) map.delete(key);
		}
	}
	for (const [token, at] of replacedAt) {
		if (now - at > SIGN_OUT_FOLLOW_MS) replacedAt.delete(token);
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

/** Remember that `old` now leads to `next`, for open sockets and sign-out. */
function remember(old: string, next: { token: string; expiresAt: Date }): void {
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
	lineage.token = next.token;
	lineage.expiresAt = next.expiresAt.getTime();
	lineage.lastUsedAt = now;
	byOldToken.set(old, lineage);
	replacedAt.set(old, now);
	byCurrentId.set(hashSessionToken(next.token), lineage);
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
	// The new ID is remembered in the same queued step, so a sign-out queued
	// behind it always finds where the old token went.
	const replaced = await oneAtATime(old, async () => {
		const next = await replaceSessionToken(db, old, options);
		if (next) remember(old, next);
		return next;
	});
	if (!replaced) return false;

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
 * For tests only: the ID of every session this process still remembers as
 * replaced, followed, waited on or queued. Read-only; a test fixture that
 * reuses session IDs checks that none of its sessions are left here.
 */
export function rememberedSessionIdsForTests(): string[] {
	return [
		...[...byOldToken.keys()].map(hashSessionToken),
		...[...replacedAt.keys()].map(hashSessionToken),
		...[...onReplaced.keys()].map(hashSessionToken),
		...byCurrentId.keys(),
		...[...byCurrentId.values()].map((lineage) => lineage.firstId),
		...queued.keys(),
	];
}

/**
 * A key for in-memory state tied to one session that stays the same when
 * the session gets a new ID, such as a passkey challenge or a try count.
 */
export function stableSessionKey(sessionId: string): string {
	return follow(byCurrentId, sessionId)?.firstId ?? sessionId;
}

/**
 * End the session this token was issued for, at its newest ID: `end` gets
 * that token. For sign-out, which a browser can send with a cookie a new ID
 * has just replaced, so only within 30 seconds of that replacement; every
 * other use of a replaced token stays refused.
 */
export function endCurrentSession<T>(
	token: string,
	end: (current: string) => Promise<T>,
): Promise<T> {
	return oneAtATime(token, () => {
		const at = replacedAt.get(token);
		const recent = at !== undefined && Date.now() - at <= SIGN_OUT_FOLLOW_MS;
		return end(recent ? currentToken(token) : token);
	});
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
