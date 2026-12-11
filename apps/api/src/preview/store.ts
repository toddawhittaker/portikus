import * as crypto from "node:crypto";
import { hashSessionToken, loadSessionById, loadSessionsByIds } from "@portikus/auth";
import type { PreviewPresentation } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";
import { sharesCourseWith } from "../courses/membership.js";
import { countActive, type PresenceConfig } from "../workspaces/workspace-view.js";

/** The session user with its gate state, as `loadSessionById` gives it. */
type SessionUser = NonNullable<Awaited<ReturnType<typeof loadSessionById>>>;

/**
 * Bootstrap tickets and preview sessions (BROWSER-HANDLING.md §9.1, §9.2,
 * §17). Only the hash of a ticket or a preview token is ever stored, the same
 * way the main session does it.
 */
function newToken(): string {
	return crypto.randomBytes(32).toString("base64url");
}

export interface GrantInput {
	userId: string;
	sessionId: string;
	workspaceId: string;
	port: number;
	previewHost: string;
	presentation: PreviewPresentation;
	ttlSeconds: number;
	/** Set when an instructor opens the preview through live help (ADR 0063). */
	liveHelpSessionId?: string;
}

/** Create a single-use bootstrap ticket and return the clear-text ticket. */
export async function createGrant(
	db: Kysely<Database>,
	input: GrantInput,
): Promise<{ ticket: string; expiresAt: Date }> {
	// No sweeper process: every new grant clears the ones nobody can use.
	await db
		.deleteFrom("preview_grants")
		.where("expires_at", "<", sql<Date>`now()`)
		.execute();
	await sweepDeadPreviewSessions(db);

	const ticket = newToken();
	const expiresAt = new Date(Date.now() + input.ttlSeconds * 1000);
	await db
		.insertInto("preview_grants")
		.values({
			user_id: input.userId,
			session_id: input.sessionId,
			workspace_id: input.workspaceId,
			port: input.port,
			preview_host: input.previewHost,
			presentation: input.presentation,
			ticket_hash: hashSessionToken(ticket),
			expires_at: expiresAt.toISOString(),
			live_help_session_id: input.liveHelpSessionId ?? null,
		})
		.execute();
	return { ticket, expiresAt };
}

/**
 * Drop preview sessions nobody can use again: revoked more than a day ago, or
 * living with a main session that has gone or run out. Kept a day so that a
 * question about a preview that was just closed can still be answered. Runs
 * with the grant sweep, because the same route is the only writer here.
 */
async function sweepDeadPreviewSessions(db: Kysely<Database>): Promise<void> {
	await db
		.deleteFrom("preview_sessions")
		.where((eb) =>
			eb.or([
				eb("revoked_at", "<", sql<Date>`now() - interval '1 day'`),
				eb.not(
					eb.exists(
						eb
							.selectFrom("sessions")
							.select("sessions.id")
							.whereRef("sessions.id", "=", "preview_sessions.session_id")
							.where("sessions.expires_at", ">", sql<Date>`now()`),
					),
				),
			]),
		)
		.execute();
}

export interface ConsumedGrant {
	user_id: string;
	session_id: string;
	workspace_id: string;
	port: number;
	preview_host: string;
	presentation: string;
	live_help_session_id: string | null;
}

/**
 * Spend a ticket for exactly this host and one of these presentations, and
 * start its preview session, in one transaction (BROWSER-HANDLING.md §9.1).
 * The update is the check: a replay, an expired ticket, or a ticket presented
 * on another host or in another way matches no row, so a refused attempt
 * leaves the ticket for the right one, and two racing requests cannot both
 * win. A session that fails to start leaves the ticket unspent.
 */
export async function exchangeGrant(
	db: Kysely<Database>,
	ticket: string,
	previewHost: string,
	presentations: readonly PreviewPresentation[],
): Promise<{ grant: ConsumedGrant; token: string } | null> {
	if (presentations.length === 0) return null;
	return db.transaction().execute(async (trx) => {
		const grant = await trx
			.updateTable("preview_grants")
			.set({ consumed_at: new Date().toISOString() })
			.where("ticket_hash", "=", hashSessionToken(ticket))
			.where("consumed_at", "is", null)
			.where("expires_at", ">", sql<Date>`now()`)
			.where("preview_host", "=", previewHost)
			.where("presentation", "in", presentations)
			.returning([
				"user_id",
				"session_id",
				"workspace_id",
				"port",
				"preview_host",
				"presentation",
				"live_help_session_id",
			])
			.executeTakeFirst();
		if (!grant) return null;
		const token = await createPreviewSession(trx, {
			userId: grant.user_id,
			sessionId: grant.session_id,
			workspaceId: grant.workspace_id,
			port: grant.port,
			previewHost: grant.preview_host,
			liveHelpSessionId: grant.live_help_session_id,
		});
		return { grant, token };
	});
}

export interface PreviewSessionInput {
	userId: string;
	sessionId: string;
	workspaceId: string;
	port: number;
	previewHost: string;
	liveHelpSessionId?: string | null;
}

/**
 * How many live preview sessions one student may hold at once. A preview
 * session already dies with the main Portikus session, but nothing bounded
 * how many one main session could pile up, so a page opening previews in a
 * loop could grow the table without limit. Fifty is far above real use: a
 * student opens a handful of ports.
 */
const MAX_PREVIEW_SESSIONS_PER_USER = 50;

/** Start a preview session and return the clear-text cookie value. */
export async function createPreviewSession(
	db: Kysely<Database>,
	input: PreviewSessionInput,
): Promise<string> {
	const token = newToken();
	await db
		.insertInto("preview_sessions")
		.values({
			token_hash: hashSessionToken(token),
			user_id: input.userId,
			session_id: input.sessionId,
			workspace_id: input.workspaceId,
			port: input.port,
			preview_host: input.previewHost,
			live_help_session_id: input.liveHelpSessionId ?? null,
		})
		.execute();
	await revokeOldestOverCap(db, input.userId);
	return token;
}

/** Revoke this user's live preview sessions past the newest fifty. */
async function revokeOldestOverCap(
	db: Kysely<Database>,
	userId: string,
): Promise<void> {
	await db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("id", "in", (eb) =>
			eb
				.selectFrom("preview_sessions")
				.select("id")
				.where("user_id", "=", userId)
				.where("revoked_at", "is", null)
				.orderBy("created_at", "desc")
				.orderBy("id", "desc")
				.offset(MAX_PREVIEW_SESSIONS_PER_USER),
		)
		.execute();
}

export interface PreviewSessionRow {
	id: string;
	user_id: string;
	session_id: string;
	workspace_id: string;
	port: number;
	preview_host: string;
	live_help_session_id: string | null;
}

const PREVIEW_SESSION_COLUMNS = [
	"id",
	"user_id",
	"session_id",
	"workspace_id",
	"port",
	"preview_host",
	"live_help_session_id",
] as const;

/** The live preview session behind a cookie, or null when it cannot be used. */
export async function loadPreviewSession(
	db: Kysely<Database>,
	token: string,
): Promise<PreviewSessionRow | null> {
	const row = await db
		.selectFrom("preview_sessions")
		.select(PREVIEW_SESSION_COLUMNS)
		.where("token_hash", "=", hashSessionToken(token))
		.where("revoked_at", "is", null)
		.executeTakeFirst();
	return row ?? null;
}

/**
 * Whether any preview session, revoked or not, was ever issued for this
 * cookie. A cookie with none was made up (SPEC.md section 24.13).
 */
export async function previewTokenIssued(
	db: Kysely<Database>,
	token: string,
): Promise<boolean> {
	const row = await db
		.selectFrom("preview_sessions")
		.select("id")
		.where("token_hash", "=", hashSessionToken(token))
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * Whether a cookie belongs to a revoked preview session for this host whose
 * workspace is no longer running. Stopping revokes the sessions, and the
 * student should still be told the workspace stopped (BROWSER-HANDLING.md §9.2).
 */
export async function revokedForStoppedWorkspace(
	db: Kysely<Database>,
	token: string,
	host: string,
): Promise<boolean> {
	const row = await db
		.selectFrom("preview_sessions")
		.innerJoin("workspaces", "workspaces.id", "preview_sessions.workspace_id")
		.select(["preview_sessions.user_id", "preview_sessions.session_id"])
		.where("preview_sessions.token_hash", "=", hashSessionToken(token))
		.where("preview_sessions.preview_host", "=", host)
		.where("preview_sessions.revoked_at", "is not", null)
		.whereRef("workspaces.owner_user_id", "=", "preview_sessions.user_id")
		.where("workspaces.state", "!=", "running")
		.executeTakeFirst();
	if (!row) return false;
	// A student who has signed out is told to sign in, not about the workspace.
	const user = await loadMainSessionUser(db, row.session_id);
	return user?.id === row.user_id;
}

/**
 * The user behind a main session row, found by its id rather than its token:
 * the preview host never sees the main session cookie, so the preview session
 * carries the id instead. The same rules as `loadSession` (SPEC.md §5.3).
 */
export async function loadMainSessionUser(
	db: Kysely<Database>,
	sessionId: string,
): Promise<SessionUser | null> {
	return loadSessionById(db, sessionId);
}

/** End one preview session. */
export async function revokePreviewSession(
	db: Kysely<Database>,
	id: string,
): Promise<void> {
	await db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("id", "=", id)
		.where("revoked_at", "is", null)
		.execute();
}

/** End every preview session of one workspace (stop, delete, reset). */
export async function revokeWorkspacePreviewSessions(
	db: Kysely<Database>,
	workspaceId: string,
): Promise<void> {
	await db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("workspace_id", "=", workspaceId)
		.where("revoked_at", "is", null)
		.execute();
}

/** End every preview session that lives with one main session (logout). */
export async function revokeSessionPreviewSessions(
	db: Kysely<Database>,
	sessionToken: string,
): Promise<void> {
	await db
		.updateTable("preview_sessions")
		.set({ revoked_at: new Date().toISOString() })
		.where("session_id", "=", hashSessionToken(sessionToken))
		.where("revoked_at", "is", null)
		.execute();
}

interface PreviewWorkspaceRow {
	id: string;
	label: string;
	state: string;
	owner_user_id: string;
	agent_address: string | null;
}

/** The live help session an instructor's preview rides on (ADR 0063). */
interface PreviewLiveHelpRow {
	workspace_id: string;
	helper_user_id: string;
	ends_at: Date;
	ended_at: Date | null;
	/** The helper still teaches the session's course and the student is in it. */
	linked: boolean;
	/** The student has a browser open on the workspace. */
	studentPresent: boolean;
}

/** The rows `/preview/authorize` needs; any may be missing. */
export interface PreviewLookup {
	session: PreviewSessionRow | null;
	user: SessionUser | null;
	workspace: PreviewWorkspaceRow | null;
	/** Present only for a preview opened through live help. */
	liveHelp: PreviewLiveHelpRow | null;
}

/**
 * Who a preview session lets in: the workspace's owner, or the helper of an
 * open live help session on this workspace (ADR 0063). The owner check is
 * widened only that way; anything else is null.
 */
export function previewAccess(
	lookup: Pick<PreviewLookup, "session" | "workspace" | "liveHelp">,
	now: number = Date.now(),
): "owner" | "helper" | null {
	const { session, workspace, liveHelp } = lookup;
	if (!session || !workspace) return null;
	if (!session.live_help_session_id) {
		return workspace.owner_user_id === session.user_id ? "owner" : null;
	}
	const open =
		liveHelp !== null &&
		liveHelp.ended_at === null &&
		new Date(liveHelp.ends_at).getTime() > now &&
		liveHelp.helper_user_id === session.user_id &&
		liveHelp.linked &&
		liveHelp.studentPresent &&
		liveHelp.workspace_id === workspace.id &&
		session.workspace_id === workspace.id;
	return open ? "helper" : null;
}

/** Every lookup cache in this process, so ending live help can clear them all. */
const liveCaches = new Set<{ clear(): void }>();

/** Forget every cached preview lookup, after a revocation made in this process. */
export function clearPreviewLookups(): void {
	for (const cache of liveCaches) cache.clear();
}

/** How long a found set of rows is reused (ADR 0034 rulings 10 and 11). */
export const PREVIEW_LOOKUP_TTL_MS = 2000;
const PREVIEW_LOOKUP_MAX_ENTRIES = 10_000;

/** The rows behind one preview session, read from the database. */
async function lookupFor(
	db: Kysely<Database>,
	config: PresenceConfig,
	session: PreviewSessionRow | null,
): Promise<PreviewLookup> {
	if (!session) return { session: null, user: null, workspace: null, liveHelp: null };
	const user = await loadMainSessionUser(db, session.session_id);
	if (!user) return { session, user: null, workspace: null, liveHelp: null };
	const workspace =
		(await db
			.selectFrom("workspaces")
			.select(["id", "label", "state", "owner_user_id", "agent_address"])
			.where("id", "=", session.workspace_id)
			.executeTakeFirst()) ?? null;
	const liveHelp = session.live_help_session_id
		? await loadLiveHelp(db, config, session.live_help_session_id, workspace)
		: null;
	return { session, user, workspace, liveHelp };
}

/**
 * The live help session row plus the two live facts the helper's socket
 * checks too: the course link and the student's presence (ADR 0063).
 */
async function loadLiveHelp(
	db: Kysely<Database>,
	config: PresenceConfig,
	id: string,
	workspace: PreviewWorkspaceRow | null,
): Promise<PreviewLiveHelpRow | null> {
	const row = await db
		.selectFrom("live_help_sessions")
		.select(["workspace_id", "helper_user_id", "course_id", "ends_at", "ended_at"])
		.where("id", "=", id)
		.executeTakeFirst();
	if (!row || !workspace) return null;
	const linked = await sharesCourseWith(db, {
		instructorId: row.helper_user_id,
		memberId: workspace.owner_user_id,
		courseId: row.course_id,
	});
	const studentPresent = (await countActive(db, row.workspace_id, config)) > 0;
	return {
		workspace_id: row.workspace_id,
		helper_user_id: row.helper_user_id,
		ends_at: row.ends_at,
		ended_at: row.ended_at,
		linked,
		studentPresent,
	};
}

/**
 * The rows behind many live preview sessions found by id, never cached, in
 * two queries however many there are: the preview, workspace and live help
 * rows in one, the main sessions' users in the other. The relay re-check
 * must see a revocation at once without a query per session (SPEC.md
 * §24.7). A session that is revoked or unknown is missing. The live help
 * facts are the ones `loadLiveHelp` reads: the course link as
 * `sharesCourseWith` decides it, and the student's presence within the
 * presence TTL.
 */
export async function loadPreviewLookupsByIds(
	db: Kysely<Database>,
	config: PresenceConfig,
	ids: readonly string[],
): Promise<Map<string, PreviewLookup>> {
	const lookups = new Map<string, PreviewLookup>();
	if (ids.length === 0) return lookups;
	const cutoff = new Date(
		Date.now() - config.PRESENCE_TTL_SECONDS * 1000,
	).toISOString();
	const rows = await db
		.selectFrom("preview_sessions as ps")
		.leftJoin("workspaces as w", "w.id", "ps.workspace_id")
		.leftJoin("live_help_sessions as lh", "lh.id", "ps.live_help_session_id")
		.select([
			"ps.id",
			"ps.user_id",
			"ps.session_id",
			"ps.workspace_id",
			"ps.port",
			"ps.preview_host",
			"ps.live_help_session_id",
			"w.id as w_id",
			"w.label as w_label",
			"w.state as w_state",
			"w.owner_user_id as w_owner_user_id",
			"w.agent_address as w_agent_address",
			"lh.id as lh_id",
			"lh.workspace_id as lh_workspace_id",
			"lh.helper_user_id as lh_helper_user_id",
			"lh.ends_at as lh_ends_at",
			"lh.ended_at as lh_ended_at",
		])
		.select((eb) =>
			// Kept in step with `sharesCourseWith` (courses/membership.ts).
			eb
				.exists(
					eb
						.selectFrom("lti_memberships as teacher")
						.innerJoin(
							"lti_memberships as member",
							"member.context_id",
							"teacher.context_id",
						)
						.innerJoin("users as staff", "staff.id", "teacher.user_id")
						.select("member.user_id")
						.whereRef("teacher.context_id", "=", "lh.course_id")
						.whereRef("teacher.user_id", "=", "lh.helper_user_id")
						.where("teacher.role", "=", "instructor")
						.where("staff.role", "<>", "administrator")
						.whereRef("member.user_id", "=", "w.owner_user_id"),
				)
				.$castTo<boolean>()
				.as("linked"),
		)
		.select((eb) =>
			// Kept in step with `countActive` (workspaces/workspace-view.ts).
			eb
				.exists(
					eb
						.selectFrom("workspace_connections as wc")
						.select("wc.workspace_id")
						.whereRef("wc.workspace_id", "=", "lh.workspace_id")
						.where("wc.last_seen_at", ">", sql<Date>`${cutoff}::timestamptz`),
				)
				.$castTo<boolean>()
				.as("student_present"),
		)
		.where("ps.id", "in", [...ids])
		.where("ps.revoked_at", "is", null)
		.execute();

	const users = await loadSessionsByIds(db, [
		...new Set(rows.map((row) => row.session_id)),
	]);
	for (const row of rows) {
		const session: PreviewSessionRow = {
			id: row.id,
			user_id: row.user_id,
			session_id: row.session_id,
			workspace_id: row.workspace_id,
			port: row.port,
			preview_host: row.preview_host,
			live_help_session_id: row.live_help_session_id,
		};
		const workspace: PreviewWorkspaceRow | null =
			row.w_id === null
				? null
				: {
						id: row.w_id,
						label: row.w_label ?? "",
						state: row.w_state ?? "",
						owner_user_id: row.w_owner_user_id ?? "",
						agent_address: row.w_agent_address,
					};
		const liveHelp: PreviewLiveHelpRow | null =
			row.lh_id === null || workspace === null
				? null
				: {
						workspace_id: row.lh_workspace_id ?? "",
						helper_user_id: row.lh_helper_user_id ?? "",
						ends_at: row.lh_ends_at as Date,
						ended_at: row.lh_ended_at,
						linked: row.linked,
						studentPresent: row.student_present,
					};
		lookups.set(row.id, {
			session,
			user: users.get(row.session_id) ?? null,
			workspace,
			liveHelp,
		});
	}
	return lookups;
}

/**
 * Remember the rows behind a preview cookie for two seconds, so a page of
 * hundreds of assets costs three queries rather than three per asset. Only
 * the rows are kept, never a decision: the caller runs every check on them
 * each time. A lookup missing any row is not kept, so a made-up or revoked
 * cookie always goes to the database. Any removal of authorization (sign-out,
 * account disable, session expiry, workspace stop or delete, a session gate)
 * therefore reaches the gateway up to two seconds late.
 */
export function createPreviewLookupCache(
	db: Kysely<Database>,
	config: PresenceConfig,
	now: () => number = Date.now,
) {
	const entries = new Map<string, { at: number; lookup: PreviewLookup }>();
	// Bumped by clear() so a lookup that started before it cannot store stale rows.
	let generation = 0;

	async function load(token: string): Promise<PreviewLookup> {
		return lookupFor(db, config, await loadPreviewSession(db, token));
	}

	/** Drop expired entries, and the oldest while full, to make room for one more. */
	function evictOldest(at: number): void {
		// Map order is insertion order, so the oldest entries come first.
		for (const [k, entry] of entries) {
			if (
				at - entry.at < PREVIEW_LOOKUP_TTL_MS &&
				entries.size < PREVIEW_LOOKUP_MAX_ENTRIES
			) {
				break;
			}
			entries.delete(k);
		}
	}

	const cache = {
		async get(token: string): Promise<PreviewLookup> {
			const key = hashSessionToken(token);
			const at = now();
			const hit = entries.get(key);
			if (hit && at - hit.at < PREVIEW_LOOKUP_TTL_MS) return hit.lookup;
			if (hit) entries.delete(key);

			const started = generation;
			const lookup = await load(token);
			if (!lookup.session || !lookup.user || !lookup.workspace) return lookup;
			if (started !== generation) return lookup;
			evictOldest(at);
			entries.set(key, { at, lookup });
			return lookup;
		},
		/** Forget everything, after a revocation made in this process. */
		clear(): void {
			generation += 1;
			entries.clear();
		},
		/** How many entries are held; for tests. */
		get size(): number {
			return entries.size;
		},
	};
	liveCaches.add(cache);
	return cache;
}
