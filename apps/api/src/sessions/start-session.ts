import {
	type AuthOptions,
	createSession,
	dexLocalUserId,
	hashSessionToken,
	type Role,
	type SessionOrigin,
	sessionCookieName,
	sessionCookieOptions,
	upsertUser,
} from "@portikus/auth";
import { type Database, notifyAdministrators, recordAudit } from "@portikus/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type Kysely, sql } from "kysely";
import { revokeKeysAtSignIn } from "../api-keys/actions.js";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";
import { claimInvitation } from "./invitations.js";

/**
 * Create a server-side session and set its cookie. Both sign-in paths, the
 * OIDC callback, the LTI launch and link confirm, end here. The origin records how it started.
 * Returns the session's id, the token's hash.
 */
export async function startSession(
	db: Kysely<Database>,
	auth: AuthOptions,
	reply: FastifyReply,
	userId: string,
	origin: SessionOrigin,
): Promise<string> {
	const session = await createSession(db, userId, auth.sessionTtlSeconds, origin);
	reply.setCookie(sessionCookieName(auth), session.token, {
		...sessionCookieOptions(auth),
		expires: session.expiresAt,
	});
	return hashSessionToken(session.token);
}

/** The client address and browser every sign-in audit row carries. */
export function requestMetadata(request: FastifyRequest): Record<string, unknown> {
	return { ip: request.ip, userAgent: request.headers["user-agent"] ?? null };
}

export interface SignInInput {
	identity: Parameters<typeof upsertUser>[1];
	role: Role;
	/** Which sign-in path this is; a launch session can never act as an administrator. */
	method: "oidc" | "lti";
	/** Metadata for the `auth.login` row, ok or denied. */
	loginMetadata: Record<string, unknown>;
	/** Extra metadata for a `user.role_changed` row beyond from and to. */
	roleChangeMetadata?: Record<string, unknown>;
	/** The ID token's `email_verified` claim was true; only OIDC sign-ins match invitations by email. */
	emailVerified?: boolean;
	/**
	 * The upstream identity namespace this OIDC sign-in came through, from the
	 * site's sign-in settings; null or absent when there is none to check.
	 */
	upstreamIssuer?: string | null;
}

export type SignInResult =
	| { ok: true; userId: string }
	| { ok: false; reason: "disabled"; userId: string }
	| { ok: false; reason: "not_invited" }
	| { ok: false; reason: "issuer_changed" };

const ISSUER_CHANGED_ALERT = {
	tone: "warning",
	title: "A sign-in was refused: the account belongs to the earlier provider",
	body: "Someone signed in with the same ID as an account made under the earlier provider's issuer or tenant, and was refused. They may hold an invitation that cannot be used until this is settled. If they are the same people, change the sign-in settings again and tick \u201cThese are the same people\u201d to carry accounts over. If the earlier account belongs to someone else, it has to be removed before the invitation can be used.",
} as const;

/**
 * Whether an existing account is bound to another upstream namespace than
 * this sign-in's. Dex keeps a connector's ID when its issuer changes, so the
 * same subject can name someone else (SPEC.md §24.13); such a sign-in never
 * reaches the account.
 */
async function boundElsewhere(
	db: Kysely<Database>,
	identity: SignInInput["identity"],
	upstreamIssuer: string,
): Promise<{ id: string; removed: boolean } | null> {
	const bound = await db
		.selectFrom("users")
		.select(["id", "upstream_issuer"])
		.where("oidc_issuer", "=", identity.issuer)
		.where("oidc_subject", "=", identity.subject)
		.executeTakeFirst();
	if (!bound || bound.upstream_issuer === null) return null;
	if (bound.upstream_issuer === upstreamIssuer) return null;
	return { id: bound.id, removed: bound.upstream_issuer === REMOVED_NAMESPACE };
}

/**
 * Whether a sign-in to this account was already refused for an issuer
 * change since accounts were last carried over, so the administrators have
 * been told once and a retry does not tell them again.
 */
async function refusedSinceCarryOver(
	db: Kysely<Database>,
	accountId: string,
): Promise<boolean> {
	const row = await db
		.selectFrom("audit_events")
		.select("id")
		.where("action", "=", "auth.login")
		.where("result", "=", "denied")
		.where("target", "=", accountId)
		.where(sql<string>`metadata->>'reason'`, "=", "issuer_changed")
		.where(
			"id",
			">",
			sql<number>`coalesce((select max(id) from audit_events where action = 'settings.signin_accounts_carried'), 0)`,
		)
		.limit(1)
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * Refuse an OIDC sign-in, or the sign-in that finds a link's SSO account,
 * whose account is bound to another upstream namespace, and write the
 * denial audit (SPEC.md §24.13). A removed account is refused as a disabled
 * one: there is nothing to carry over. Null lets the sign-in go on.
 */
export async function refuseBoundElsewhere(
	db: Kysely<Database>,
	identity: SignInInput["identity"],
	upstreamIssuer: string | null | undefined,
	loginMetadata: Record<string, unknown>,
): Promise<Extract<SignInResult, { ok: false }> | null> {
	if (!upstreamIssuer) return null;
	const bound = await boundElsewhere(db, identity, upstreamIssuer);
	if (bound === null) return null;
	if (bound.removed) {
		await recordAudit(db, {
			actor: `user:${bound.id}`,
			target: bound.id,
			action: "auth.login",
			result: "denied",
			metadata: { ...loginMetadata, reason: "removed" },
		});
		return { ok: false, reason: "disabled", userId: bound.id };
	}
	const alerted = await refusedSinceCarryOver(db, bound.id);
	await recordAudit(db, {
		actor: `subject:${identity.subject}`,
		target: bound.id,
		action: "auth.login",
		result: "denied",
		metadata: { ...loginMetadata, reason: "issuer_changed" },
	});
	if (!alerted) await notifyAdministrators(db, ISSUER_CHANGED_ALERT);
	return { ok: false, reason: "issuer_changed" };
}

/**
 * Whether this OIDC sign-in may proceed: an existing account, a Dex local
 * password (Add user made it), or a claimed invitation (SPEC.md §24.13).
 * An LTI launch is enrolment by a platform the administrator registered,
 * so it never comes here.
 */
async function admitted(db: Kysely<Database>, input: SignInInput): Promise<boolean> {
	const { identity } = input;
	const existing = await db
		.selectFrom("users")
		.select("id")
		.where("oidc_issuer", "=", identity.issuer)
		.where("oidc_subject", "=", identity.subject)
		.executeTakeFirst();
	if (existing) return true;
	if (dexLocalUserId(identity.subject) !== null) return true;
	const claimed = await claimInvitation(db, {
		identity,
		providerRole: input.role,
		emailVerified: input.emailVerified === true,
	});
	return claimed !== null;
}

/**
 * The shared tail of both sign-in paths: refuse an OIDC sign-in whose
 * account belongs to another upstream issuer, admit or refuse a first OIDC
 * sign-in, upsert the user, record a role change, refuse a disabled user,
 * else start the session. Each path writes its own response; this writes
 * the audit rows.
 */
export async function completeSignIn(
	db: Kysely<Database>,
	auth: AuthOptions,
	reply: FastifyReply,
	input: SignInInput,
): Promise<SignInResult> {
	const { identity, role, loginMetadata } = input;
	if (input.method === "oidc") {
		const refused = await refuseBoundElsewhere(
			db,
			identity,
			input.upstreamIssuer,
			loginMetadata,
		);
		if (refused) return refused;
	}
	if (input.method === "oidc" && !(await admitted(db, input))) {
		// Prefix the subject so a crafted one cannot look like `user:<uuid>`.
		await recordAudit(db, {
			actor: `subject:${identity.subject}`,
			target: identity.subject,
			action: "auth.login",
			result: "denied",
			metadata: { ...loginMetadata, reason: "not_invited" },
		});
		return { ok: false, reason: "not_invited" };
	}
	const user = await db.transaction().execute(async (trx) => {
		const upserted = await upsertUser(trx, identity, role);
		const { previousRole } = upserted;
		// An account made before namespaces were recorded takes this one now.
		if (input.method === "oidc" && input.upstreamIssuer) {
			await trx
				.updateTable("users")
				.set({ upstream_issuer: input.upstreamIssuer })
				.where("id", "=", upserted.id)
				.where("upstream_issuer", "is", null)
				.execute();
		}
		// `role` is what the provider gave; the audit follows the effective role.
		if (previousRole !== null && previousRole !== upserted.role) {
			// Roles come from identity-provider groups or LTI roles (SPEC.md §24.11).
			await recordAudit(trx, {
				actor: "identity-provider",
				target: upserted.id,
				action: "user.role_changed",
				result: "ok",
				metadata: {
					from: previousRole,
					to: upserted.role,
					...input.roleChangeMetadata,
				},
			});
		}
		// A key is staff-only, as when an administrator demotes someone (SPEC.md §24.13).
		if (
			previousRole !== null &&
			previousRole !== "student" &&
			upserted.role === "student"
		) {
			await revokeKeysAtSignIn(trx, upserted.id, {
				reason: "role_removed",
				...input.roleChangeMetadata,
			});
		}
		return upserted;
	});
	if (user.disabledAt) {
		await recordAudit(db, {
			actor: `user:${user.id}`,
			target: user.id,
			action: "auth.login",
			result: "denied",
			metadata: loginMetadata,
		});
		return { ok: false, reason: "disabled", userId: user.id };
	}
	await startSession(db, auth, reply, user.id, {
		method: input.method,
		courseUserId: null,
	});
	await recordAudit(db, {
		actor: `user:${user.id}`,
		target: user.id,
		action: "auth.login",
		result: "ok",
		metadata: loginMetadata,
	});
	return { ok: true, userId: user.id };
}
