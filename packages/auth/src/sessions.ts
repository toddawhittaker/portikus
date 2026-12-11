import { randomBytes } from "node:crypto";
import type { SessionMethod } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";
import { dexLocalUserId } from "./dex-subject.js";
import { sha256Hex } from "./hash.js";
import { secondFactorApplies } from "./second-factor.js";
import { type AuthUser, isStaff, type Role } from "./types.js";

export interface OidcIdentity {
	issuer: string;
	subject: string;
	email: string | null;
	displayName: string;
	/** The `preferred_username` claim; the workspace label comes from it. */
	preferredUsername: string | null;
}

/** The cookie holds the token; the database only ever sees this hash, the session's id. */
export function hashSessionToken(token: string): string {
	return sha256Hex(token);
}

export type { SessionMethod };

export interface SessionOrigin {
	method: SessionMethod;
	/** The linked course identity that launched an 'lti' session, else null. */
	courseUserId: string | null;
}

/**
 * Create the user on first login, otherwise refresh the profile and the
 * provider's role. `role` is the role this sign-in gave; it is stored as
 * `provider_role`, and `users.role` becomes the effective role with any
 * stored grant. `previousRole` is the effective role before this
 * login, or null for a new user, so a role change can be audited.
 */
export async function upsertUser(
	db: Kysely<Database>,
	identity: OidcIdentity,
	role: Role,
): Promise<
	// Acceptance, the second factor and the course state are the session's business; loadSession decides them.
	Omit<
		AuthUser,
		| "mustAcceptUse"
		| "secondFactor"
		| "secondFactorApplies"
		| "postCourse"
		| "staffOnly"
	> & {
		disabledAt: string | null;
		previousRole: Role | null;
	}
> {
	const now = new Date().toISOString();
	const previous = await db
		.selectFrom("users")
		.select("role")
		.where("oidc_issuer", "=", identity.issuer)
		.where("oidc_subject", "=", identity.subject)
		.executeTakeFirst();
	const row = await db
		.insertInto("users")
		.values({
			oidc_issuer: identity.issuer,
			oidc_subject: identity.subject,
			email: identity.email,
			display_name: identity.displayName,
			preferred_username: identity.preferredUsername,
			role,
			provider_role: role,
			last_login_at: now,
			updated_at: now,
		})
		.onConflict((oc) =>
			oc.columns(["oidc_issuer", "oidc_subject"]).doUpdateSet({
				email: identity.email,
				// A Dex password's name is its username, so keep the stored display name then.
				display_name: sql<string>`case
					when excluded.display_name = users.preferred_username then users.display_name
					else excluded.display_name end`,
				// Dex sends none for a password made through its API, so keep the stored one.
				preferred_username: sql<
					string | null
				>`coalesce(excluded.preferred_username, users.preferred_username)`,
				provider_role: role,
				// In SQL so a grant written concurrently is never overwritten by a stale read.
				role: sql<Role>`case
					when users.granted_role = 'administrator' or excluded.provider_role = 'administrator' then 'administrator'
					when users.granted_role = 'instructor' or excluded.provider_role = 'instructor' then 'instructor'
					else 'student' end`,
				last_login_at: now,
				updated_at: now,
			}),
		)
		.returning([
			"id",
			"email",
			"display_name",
			"role",
			"disabled_at",
			"must_change_password",
		])
		.executeTakeFirstOrThrow();

	return {
		id: row.id,
		email: row.email,
		displayName: row.display_name,
		role: row.role,
		mustChangePassword: row.must_change_password,
		disabledAt:
			row.disabled_at === null ? null : new Date(row.disabled_at).toISOString(),
		previousRole: previous ? previous.role : null,
	};
}

export async function createSession(
	db: Kysely<Database>,
	userId: string,
	ttlSeconds: number,
	origin: SessionOrigin,
): Promise<{ token: string; expiresAt: Date }> {
	// No sweeper process: every new session clears the expired rows.
	await db.deleteFrom("sessions").where("expires_at", "<", new Date()).execute();

	const token = newSessionToken();
	const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

	await db
		.insertInto("sessions")
		.values({
			id: hashSessionToken(token),
			user_id: userId,
			expires_at: expiresAt.toISOString(),
			method: origin.method,
			course_user_id: origin.courseUserId,
			last_seen_at: new Date().toISOString(),
		})
		.execute();

	return { token, expiresAt };
}

function newSessionToken(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * Give the session a new ID in place, so its rows follow it and the old
 * token finds nothing (SPEC.md section 5.3). With `secondFactorPassed` the
 * same statement records the proof, so a proof never lands on a session
 * that lost its ID to another request. Returns the new token, or null
 * when the old one names no session.
 */
export async function replaceSessionToken(
	db: Kysely<Database>,
	token: string,
	options: { secondFactorPassed?: boolean } = {},
): Promise<{ token: string; expiresAt: Date } | null> {
	const next = newSessionToken();
	const row = await db
		.updateTable("sessions")
		.set({
			id: hashSessionToken(next),
			...(options.secondFactorPassed
				? { second_factor_at: new Date().toISOString() }
				: {}),
		})
		.where("id", "=", hashSessionToken(token))
		.returning("expires_at")
		.executeTakeFirst();
	return row ? { token: next, expiresAt: new Date(row.expires_at) } : null;
}

/**
 * A session with no request for this long ends (SPEC.md section 5.3). An
 * open tab's background traffic counts, so only closed or sleeping tabs
 * reach it. Fixed: NIST SP 800-63B's inactivity figure, not a setting.
 */
export const SESSION_IDLE_SECONDS = 30 * 60;

/** `last_seen_at` is written at most this often, so busy tabs cost few writes. */
const SESSION_SEEN_WRITE_SECONDS = 60;

/**
 * How long a session may rely on an administrator or instructor role that
 * the identity provider gave, so a role removed there takes effect within
 * this bound (SPEC.md section 24.13). Twelve hours spares instructors and
 * long-running agents an hourly sign-in.
 */
export const ELEVATED_SESSION_MAX_SECONDS = 12 * 3600;

/**
 * True when the session relies on an elevated role the identity provider or
 * the LMS gave, not on a Portikus grant (a lower grant does not count), so
 * the twelve-hour limit applies (SPEC.md section 24.13). So does any session
 * whose account holds an instructor membership the LMS gave, whatever the
 * sign-in method and the account's role: linking moves the membership to the
 * SSO account. Dex local-password accounts get their role from Portikus.
 */
export function roleFromProvider(row: {
	role: string;
	granted_role: string | null;
	method: string;
	oidc_subject: string;
	lms_instructor: boolean;
}): boolean {
	if (row.lms_instructor) return true;
	return (
		row.role !== "student" &&
		// The effective role is the higher of grant and provider role.
		row.granted_role !== row.role &&
		dexLocalUserId(row.oidc_subject) === null
	);
}

/**
 * Resolve a session token to its user, counting the lookup as activity.
 * Returns null when the session is unknown, expired or idle too long, when the account has been disabled, or when it is a
 * course account retired by a link (ADR 0026), or a launch through a linked
 * course account that is now disabled, so that
 * revoking access takes effect on the next request (SPEC.md section 5.3).
 * A launch session also dies once its account is an administrator, however
 * the role arrived.
 */
export async function loadSession(
	db: Kysely<Database>,
	token: string,
): Promise<AuthUser | null> {
	return loadSessionById(db, hashSessionToken(token));
}

/**
 * The rows `loadSession` judges, before any session filter: one per live,
 * unretired session, with its user and the site settings.
 */
function sessionRows(db: Kysely<Database>) {
	return (
		db
			.selectFrom("sessions")
			.innerJoin("users", "users.id", "sessions.user_id")
			.leftJoin("settings", (join) => join.on("settings.id", "=", 1))
			.select([
				"sessions.id as session_id",
				"sessions.expires_at",
				"users.id as user_id",
				"users.email",
				"users.display_name",
				"users.role",
				"users.granted_role",
				"sessions.created_at",
				"users.disabled_at",
				"users.must_change_password",
				"users.acceptable_use_version as accepted_use_version",
				"settings.acceptable_use_version as current_use_version",
				"users.oidc_issuer",
				"users.oidc_subject",
				"sessions.method",
				"sessions.second_factor_at",
				"sessions.last_seen_at",
				"settings.staff_only",
			])
			.select((eb) =>
				eb
					.exists(
						eb
							.selectFrom("user_second_factors")
							.select("user_second_factors.id")
							.whereRef("user_second_factors.user_id", "=", "users.id"),
					)
					.as("has_second_factor"),
			)
			.select((eb) =>
				eb
					.exists(
						eb
							.selectFrom("lti_memberships")
							.select("lti_memberships.user_id")
							// Memberships always live on the account a session belongs to after linking (ADR 0026).
							.whereRef("lti_memberships.user_id", "=", "users.id")
							.where("lti_memberships.role", "=", "instructor"),
					)
					.$castTo<boolean>()
					.as("lms_instructor"),
			)
			// Post-course (SPEC.md section 5.2): a student whose every course is closed and
			// who teaches none; closing a course does not freeze instructors.
			.select((eb) => {
				// Memberships always live on the account a session belongs to after linking (ADR 0026).
				const memberships = (kind: "any" | "open" | "instructor") => {
					const held = eb
						.selectFrom("lti_memberships")
						.innerJoin("lti_contexts", "lti_contexts.id", "lti_memberships.context_id")
						.select("lti_memberships.user_id")
						.whereRef("lti_memberships.user_id", "=", "users.id");
					return eb.exists(
						kind === "open"
							? held.where("lti_contexts.closed_at", "is", null)
							: kind === "instructor"
								? held.where("lti_memberships.role", "=", "instructor")
								: held,
					);
				};
				return eb
					.and([
						eb("users.role", "=", "student"),
						memberships("any"),
						eb.not(memberships("open")),
						eb.not(memberships("instructor")),
					])
					.$castTo<boolean>()
					.as("post_course");
			})
			.where((eb) =>
				eb.or([
					eb("sessions.method", "<>", "lti"),
					eb("users.role", "<>", "administrator"),
				]),
			)
			.where(({ not, exists, selectFrom }) =>
				not(
					exists(
						selectFrom("account_links")
							.select("account_links.course_user_id")
							.whereRef("account_links.course_user_id", "=", "users.id"),
					),
				),
			)
			// A launch session dies with its link, even one resolved just before an
			// unlink, and with its course account's disable (SPEC.md section 5.3).
			.where((eb) =>
				eb.or([
					eb("sessions.method", "<>", "lti"),
					eb("sessions.course_user_id", "is", null),
					eb.exists(
						eb
							.selectFrom("account_links as own_link")
							.innerJoin("users as source", "source.id", "own_link.course_user_id")
							.select("own_link.course_user_id")
							.whereRef("own_link.course_user_id", "=", "sessions.course_user_id")
							.whereRef("own_link.user_id", "=", "sessions.user_id")
							.where("source.disabled_at", "is", null),
					),
				]),
			)
	);
}

type SessionRow = Awaited<
	ReturnType<ReturnType<typeof sessionRows>["executeTakeFirstOrThrow"]>
>;

/**
 * What one session row comes to: ended (to be deleted), refused, or its
 * user, with whether `last_seen_at` is due a write.
 */
function judgeSession(
	row: SessionRow,
	now: number,
): { ended: true } | { ended: false; user: AuthUser | null; touch: boolean } {
	const idleMs = now - new Date(row.last_seen_at).getTime();
	const ended =
		new Date(row.expires_at).getTime() <= now ||
		idleMs >= SESSION_IDLE_SECONDS * 1000 ||
		(roleFromProvider(row) &&
			now - new Date(row.created_at).getTime() >= ELEVATED_SESSION_MAX_SECONDS * 1000);
	if (ended) return { ended: true };
	if (row.disabled_at !== null) return { ended: false, user: null, touch: false };

	const touch = idleMs >= SESSION_SEEN_WRITE_SECONDS * 1000;
	const applies = secondFactorApplies(row);
	const user: AuthUser = {
		id: row.user_id,
		email: row.email,
		displayName: row.display_name,
		role: row.role,
		mustChangePassword: row.must_change_password,
		// No settings row yet means version 1, the column default.
		mustAcceptUse: row.accepted_use_version !== (row.current_use_version ?? 1),
		secondFactor:
			row.second_factor_at !== null || !applies
				? null
				: row.has_second_factor
					? "verify"
					: "enrol",
		secondFactorApplies: applies,
		postCourse: row.post_course,
		// Never "not a student": a role nobody foresaw is refused too.
		staffOnly: row.staff_only === true && !isStaff(row.role),
	};
	return { ended: false, user, touch };
}

/**
 * `loadSession` by the session's id, the token's hash. The preview gateway
 * holds only the id, and must apply the same rules.
 */
export async function loadSessionById(
	db: Kysely<Database>,
	id: string,
): Promise<AuthUser | null> {
	return (await loadSessionsByIds(db, [id])).get(id) ?? null;
}

/**
 * `loadSessionById` for many sessions in one query, keyed by session id; a
 * session that `loadSessionById` would refuse is missing. Ended sessions are
 * deleted and due `last_seen_at` writes made, one statement each.
 */
export async function loadSessionsByIds(
	db: Kysely<Database>,
	ids: readonly string[],
): Promise<Map<string, AuthUser>> {
	const users = new Map<string, AuthUser>();
	if (ids.length === 0) return users;
	const rows = await sessionRows(db)
		.where("sessions.id", "in", [...ids])
		.execute();

	const now = Date.now();
	const ended: string[] = [];
	const touched: string[] = [];
	for (const row of rows) {
		const judged = judgeSession(row, now);
		if (judged.ended) {
			ended.push(row.session_id);
			continue;
		}
		if (judged.user === null) continue;
		if (judged.touch) touched.push(row.session_id);
		users.set(row.session_id, judged.user);
	}
	if (ended.length > 0) {
		await db.deleteFrom("sessions").where("id", "in", ended).execute();
	}
	if (touched.length > 0) {
		await db
			.updateTable("sessions")
			.set({ last_seen_at: new Date(now).toISOString() })
			.where("id", "in", touched)
			.execute();
	}
	return users;
}

export async function deleteSession(
	db: Kysely<Database>,
	token: string,
): Promise<string | null> {
	const row = await db
		.deleteFrom("sessions")
		.where("id", "=", hashSessionToken(token))
		.returning("user_id")
		.executeTakeFirst();
	return row?.user_id ?? null;
}

/** How the session with this id started, or null when there is none. */
export async function sessionOrigin(
	db: Kysely<Database>,
	sessionId: string,
): Promise<SessionOrigin | null> {
	const row = await db
		.selectFrom("sessions")
		.select(["method", "course_user_id"])
		.where("id", "=", sessionId)
		.executeTakeFirst();
	if (!row) return null;
	return { method: row.method, courseUserId: row.course_user_id };
}
