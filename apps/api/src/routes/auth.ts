import {
	bindLinkIntent,
	connectorCookieName,
	connectorCookieOptions,
	DEX_ACCOUNT_ISSUER,
	deleteSession,
	dexConnectorId,
	findLinkIntent,
	hashSessionToken,
	type LinkIntent,
	type LoginState,
	localDexUserId,
	loginCookieName,
	loginCookieOptions,
	mapRole,
	OidcError,
	platformIssuerOf,
	sessionCookieName,
	sessionCookieOptions,
} from "@portikus/auth";
import {
	type ApiError,
	type LinkError,
	type MeResponse,
	NOT_INVITED_PATH,
} from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { toAuthOptions } from "../auth-options.js";
import type { ServerDeps } from "../deps.js";
import { revokeSessionPreviewSessions } from "../preview/store.js";
import { completeSignIn, requestMetadata } from "../sessions/start-session.js";
import { finishSigninTest, signinTestOf, upstreamIssuerOf } from "../site/signin.js";
import { readSiteView } from "../site/view.js";

const DENIED_MESSAGE = "Your account is not authorized to use Portikus";
const ISSUER_CHANGED_MESSAGE =
	"Portikus's sign-in provider changed, and your account belongs to the earlier one. Ask your administrator to confirm it is still you, or for an invitation.";

/** Log the library's error name and code, never its message, which can carry a code or token (STACK.md section 15). */
function logOidcFailure(request: FastifyRequest, error: OidcError): void {
	request.log.warn(
		{ reason: "oidc_failed", errorName: error.causeName, errorCode: error.causeCode },
		"sign-in with the identity provider failed",
	);
}

/** Login, logout, and the current-user route (SPEC.md §5.1, §5.2, §5.3). */
export function registerAuthRoutes(
	app: FastifyInstance,
	{ db, config, oidc, dex }: ServerDeps,
): void {
	const auth = toAuthOptions(config);
	const sessionCookie = sessionCookieName(auth);
	const loginCookie = loginCookieName(auth);
	const connectorCookie = connectorCookieName(auth);

	async function audit(
		request: FastifyRequest,
		action: string,
		actor: string,
		target: string,
		result: string,
	): Promise<void> {
		await recordAudit(db, {
			actor,
			target,
			action,
			result,
			metadata: requestMetadata(request),
		});
	}

	function fail(
		reply: FastifyReply,
		status: number,
		code: ApiError["code"],
		message: string,
	) {
		return reply.status(status).send({ code, message });
	}

	app.get("/auth/login", async (request, reply) => {
		if (!oidc) {
			return fail(reply, 500, "INTERNAL", "Login is not configured");
		}
		// A session ended at the elevated-role limit signs in again through the
		// same connector, without Dex's chooser (SPEC.md section 24.13).
		const raw = request.cookies[connectorCookie];
		const remembered = raw ? request.unsignCookie(raw) : null;
		const connectorId = remembered?.valid ? remembered.value : null;
		const { url, state } = await oidc.buildLoginRedirect(
			connectorId ? { connectorId } : {},
		);
		reply.setCookie(loginCookie, JSON.stringify(state), {
			...loginCookieOptions(auth),
			signed: true,
		});
		return reply.redirect(url, 302);
	});

	/** The state the login cookie carries, or null when it is missing, forged or unreadable. */
	function readLoginState(request: FastifyRequest): LoginState | null {
		const raw = request.cookies[loginCookie];
		const unsigned = raw ? request.unsignCookie(raw) : null;
		if (!unsigned?.valid || !unsigned.value) return null;
		try {
			return JSON.parse(unsigned.value) as LoginState;
		} catch {
			return null;
		}
	}

	app.get("/auth/callback", async (request, reply) => {
		if (!oidc) {
			return fail(reply, 500, "INTERNAL", "Login is not configured");
		}

		const loginState = readLoginState(request);
		if (!loginState) return loginExpired(request, reply);

		reply.clearCookie(loginCookie, loginCookieOptions(auth));

		const callbackUrl = new URL(request.url, auth.publicUrl);

		// An administrator's test of the sign-in provider (ADR 0059): it signs no one in.
		const test = signinTestOf(loginState);
		if (test === "invalid") {
			return fail(
				reply,
				400,
				"VALIDATION_FAILED",
				"The test sign-in request is not valid. Start the test again.",
			);
		}
		if (test) {
			const to = await finishSigninTest(
				{ db, oidc, auth },
				request,
				callbackUrl,
				loginState,
				test,
			);
			return reply.redirect(to, 302);
		}

		// A stored intent under this state means the course account asked to
		// link (ADR 0026); otherwise a sign-in.
		const intent = await findLinkIntent(db, loginState.state);
		if (intent) {
			return linkCallback(request, reply, callbackUrl, loginState, intent);
		}

		return signInCallback(oidc, request, reply, callbackUrl, loginState);
	});

	/** The callback without a readable login cookie. */
	async function loginExpired(request: FastifyRequest, reply: FastifyReply) {
		// A link attempt whose cookie is gone still belongs on the link page.
		const { state } = request.query as { state?: unknown };
		if (typeof state === "string" && (await findLinkIntent(db, state))) {
			return reply.redirect("/link?error=expired", 302);
		}
		return fail(
			reply,
			400,
			"VALIDATION_FAILED",
			"The login request expired. Please sign in again.",
		);
	}

	/** The callback of an ordinary sign-in. */
	async function signInCallback(
		client: NonNullable<ServerDeps["oidc"]>,
		request: FastifyRequest,
		reply: FastifyReply,
		callbackUrl: URL,
		loginState: LoginState,
	) {
		let completed: Awaited<ReturnType<typeof client.completeLogin>>;
		try {
			completed = await client.completeLogin(callbackUrl, loginState);
		} catch (error) {
			if (error instanceof OidcError) {
				logOidcFailure(request, error);
				await audit(request, "auth.login", "unknown", "unknown", "failed");
				return fail(reply, 401, "UNAUTHORIZED", "Sign-in failed. Please try again.");
			}
			throw error;
		}

		const { identity, claims } = completed;
		const role = mapRole(claims, auth);
		if (!role) {
			// Prefix the subject so a crafted one cannot look like `user:<uuid>`.
			await recordAudit(db, {
				actor: `subject:${identity.subject}`,
				target: identity.subject,
				action: "auth.login",
				result: "denied",
				metadata: requestMetadata(request),
			});
			return fail(reply, 403, "FORBIDDEN", DENIED_MESSAGE);
		}

		const signedIn = await completeSignIn(db, auth, reply, {
			identity,
			role,
			method: "oidc",
			loginMetadata: requestMetadata(request),
			roleChangeMetadata: { source: "oidc" },
			emailVerified: claims.email_verified === true,
			upstreamIssuer: upstreamIssuerOf(
				await readSiteView(config.SITE_VIEW_FILE),
				identity,
			),
		});
		// The web app's page tells them to ask for an invitation (SPEC.md §24.13).
		if (!signedIn.ok && signedIn.reason === "not_invited") {
			return reply.redirect(NOT_INVITED_PATH, 302);
		}
		if (!signedIn.ok && signedIn.reason === "issuer_changed") {
			return fail(reply, 403, "FORBIDDEN", ISSUER_CHANGED_MESSAGE);
		}
		if (!signedIn.ok) return fail(reply, 403, "FORBIDDEN", DENIED_MESSAGE);
		// Sign-in replaces any session this browser already had (SPEC.md section 5.3).
		if (request.sessionToken) await endSession(request.sessionToken);
		rememberConnector(reply, identity);
		return reply.redirect("/", 302);
	}

	/** Remember the Dex connector this person used, for the next sign-in. */
	function rememberConnector(
		reply: FastifyReply,
		identity: { issuer: string; subject: string },
	): void {
		if (identity.issuer !== DEX_ACCOUNT_ISSUER) return;
		const connectorId = dexConnectorId(identity.subject);
		if (connectorId) {
			reply.setCookie(connectorCookie, connectorId, connectorCookieOptions(auth));
		}
	}

	/**
	 * The callback in link mode: it never creates, updates
	 * or signs in a user. It only binds the SSO account to the intent, and
	 * every outcome goes to /link.
	 */
	async function linkCallback(
		request: FastifyRequest,
		reply: FastifyReply,
		callbackUrl: URL,
		loginState: LoginState,
		intent: LinkIntent,
	) {
		if (!oidc) return fail(reply, 500, "INTERNAL", "Login is not configured");
		const refuse = async (
			code: LinkError,
			result: "failed" | "denied",
			ssoUserId: string | null,
		) => {
			const who = ssoUserId ?? intent.courseUserId;
			await recordAudit(db, {
				actor: `user:${who}`,
				target: who,
				action: "user.linked",
				result: result,
				metadata: {
					reason: code,
					courseUserId: intent.courseUserId,
					...requestMetadata(request),
				},
			});
			return reply.redirect(`/link?error=${code}`, 302);
		};

		const sessionId = request.sessionToken
			? hashSessionToken(request.sessionToken)
			: null;
		if (intent.sessionId !== sessionId)
			return refuse("session_changed", "failed", null);
		if (intent.userId !== null || intent.expiresAt <= new Date()) {
			return refuse("expired", "failed", null);
		}

		let completed: Awaited<ReturnType<typeof oidc.completeLogin>>;
		try {
			completed = await oidc.completeLogin(callbackUrl, loginState);
		} catch (error) {
			if (error instanceof OidcError) {
				logOidcFailure(request, error);
				return refuse("failed", "failed", null);
			}
			throw error;
		}
		if (!mapRole(completed.claims, auth)) {
			return refuse("not_authorized", "denied", null);
		}

		// Only the issuer and subject find the account, never email or username.
		const sso = await db
			.selectFrom("users")
			.select(["id", "disabled_at"])
			.where("oidc_issuer", "=", completed.identity.issuer)
			.where("oidc_subject", "=", completed.identity.subject)
			.executeTakeFirst();
		if (!sso) return refuse("no_account", "denied", null);
		if (sso.disabled_at !== null) return refuse("not_authorized", "denied", sso.id);

		const course = await db
			.selectFrom("users")
			.select("oidc_issuer")
			.where("id", "=", intent.courseUserId)
			.executeTakeFirstOrThrow();
		const platformIssuer = platformIssuerOf(course.oidc_issuer);
		const taken = await db
			.selectFrom("account_links")
			.select("course_user_id")
			.where("user_id", "=", sso.id)
			.where("platform_issuer", "=", platformIssuer)
			.executeTakeFirst();
		if (taken) return refuse("already_linked", "denied", sso.id);

		const bound = await bindLinkIntent(db, {
			state: loginState.state,
			sessionId: intent.sessionId,
			userId: sso.id,
		});
		if (bound) return refuse(bound, "failed", sso.id);
		return reply.redirect("/link", 302);
	}

	async function endSession(token: string): Promise<void> {
		// A preview session lives with the main one, so ending it ends that
		// too (BROWSER-HANDLING.md §9.2). The row would go with the cascade
		// below anyway; revoking first makes the intent explicit and leaves
		// no window where the preview still authorizes.
		await revokeSessionPreviewSessions(db, token);
		await deleteSession(db, token);
	}

	app.post("/auth/logout", async (request, reply) => {
		const user = request.user;
		if (request.sessionToken) await endSession(request.sessionToken);
		if (user) {
			await audit(request, "auth.logout", `user:${user.id}`, user.id, "ok");
		}
		reply.clearCookie(sessionCookie, sessionCookieOptions(auth));
		return reply.redirect("/", 303);
	});

	app.get("/auth/me", async (request, reply) => {
		if (!request.user) {
			return fail(reply, 401, "UNAUTHORIZED", "Sign in to continue");
		}
		// The session user has no sign-in name; it lives on the user row.
		const row = await db
			.selectFrom("users")
			.select(["oidc_issuer", "oidc_subject", "preferred_username"])
			.where("id", "=", request.user.id)
			.executeTakeFirst();
		if (!row) {
			return fail(reply, 401, "UNAUTHORIZED", "Sign in to continue");
		}
		// A Dex subject is an opaque blob, so prefer the username.
		const signInName = row.preferred_username || row.oidc_subject;
		// Settings offers Password only where POST /me/password can work (SPEC.md section 5.3).
		const localPassword = dex !== undefined && localDexUserId(row) !== null;
		const { secondFactorApplies: _applies, ...user } = request.user;
		const body: MeResponse = { ...user, signInName, localPassword };
		return reply.send(body);
	});
}
