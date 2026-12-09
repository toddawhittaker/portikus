import {
	checkLaunchState,
	consumeLoginState,
	courseIssuer,
	createKeySetSource,
	isOnOrigin,
	type LtiLaunch,
	type LtiLoginParams,
	type LtiPlatform,
	ltiStateCookieName,
	ltiStateCookieOptions,
	readLtiStateCookie,
	resolveIdentity,
	saveLoginState,
	staleLtiStateCookies,
	startLtiLogin,
	toolJwks,
	validateLaunchToken,
} from "@portikus/auth";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sql } from "kysely";
import { toAuthOptions } from "../auth-options.js";
import type { ServerDeps } from "../deps.js";
import { escapeHtml, sendError } from "../http.js";
import { pickerPage, saveDeepLinkRequest } from "../lti/deep-link.js";
import { ltiCsp, ltiPageShell } from "../lti/page.js";
import { saveStarterLaunch, starterFromCustom } from "../lti/starter.js";
import {
	completeSignIn,
	requestMetadata,
	startSession,
} from "../sessions/start-session.js";

const LOGIN_PARAMS = [
	"iss",
	"login_hint",
	"target_link_uri",
	"lti_message_hint",
	"client_id",
	"lti_deployment_id",
] as const;

const COULD_NOT_FINISH =
	"Portikus could not finish opening here. Open it again from your course; if this keeps happening, ask your instructor to set Portikus to open in a new window.";
const COULD_NOT_SIGN_IN =
	"Portikus could not sign you in from your course. Open it again from your course; if this keeps happening, ask your instructor.";
const NOT_AUTHORIZED = "Your account is not authorized to use Portikus.";
const ADMIN_BY_SSO =
	"This account is an administrator account. Administrators sign in with SSO, not from a course.";
const BAD_LOGIN =
	"Portikus did not recognise this link from your course. Ask your instructor to check how Portikus is set up.";

/** A small LTI page for a refusal or the new-tab step. */
function page(heading: string, sentence: string, form = ""): string {
	return ltiPageShell({
		heading,
		content: `<p>${escapeHtml(sentence)}</p>\n${form}`,
		css: `main { max-width: 32rem; margin: 1.5rem; padding: 1.5rem; background: var(--raised); border: 1px solid var(--line); border-radius: 8px; }
h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
p { margin: 0; color: var(--muted); }
form { margin-top: 1rem; }
button { font: inherit; font-weight: 600; padding: 0.5rem 1rem; border: 0; border-radius: 6px; background: var(--accent); color: var(--on-accent); cursor: pointer; }
button:hover { background: var(--accent-hover); }
button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }`,
	});
}

/** Re-submit the login initiation as a top-level request in a new tab. */
function newTabPage(params: LtiLoginParams): string {
	const fields = LOGIN_PARAMS.filter((name) => params[name] !== undefined)
		.map(
			(name) =>
				`<input type="hidden" name="${name}" value="${escapeHtml(params[name] ?? "")}">`,
		)
		.join("\n");
	const form = `<form method="post" action="/lti/login" target="_blank">
${fields}
<button type="submit">Open Portikus in a new tab</button>
</form>
`;
	return page(
		"Open Portikus in a new tab",
		"Your course opened Portikus inside a frame, where it cannot run. Open it in its own tab to continue.",
		form,
	);
}

/**
 * Only a top-level navigation may start a login. Any page can fire an image
 * or fetch at it, and each would add a state cookie until the browser
 * evicts the session cookie. No header means an older browser navigating.
 * A prefetch or prerender says `document` too, so it is refused by its
 * purpose header.
 */
function isNavigation(request: FastifyRequest): boolean {
	const dest = request.headers["sec-fetch-dest"];
	if (dest !== undefined && dest !== "document") return false;
	const secPurpose = String(request.headers["sec-purpose"] ?? "");
	if (secPurpose.includes("prefetch") || secPurpose.includes("prerender")) return false;
	return request.headers.purpose !== "prefetch";
}

function isFramed(request: FastifyRequest): boolean {
	const dest = request.headers["sec-fetch-dest"];
	return dest === "iframe" || dest === "frame";
}

/**
 * A launch issues a session only to a positively identified top-level
 * document (SPEC.md 24.3). Every supported browser sends the header, so a
 * launch without it is refused rather than trusted to be unframed.
 */
function isTopLevelDocument(request: FastifyRequest): boolean {
	return request.headers["sec-fetch-dest"] === "document";
}

/** Refusals anyone can cause without a login of their own: logged, never audited. */
const UNAUDITED_REFUSALS = new Set(["framed", "not_top_level", "state_missing"]);

/** Refusals that get the 400 "could not finish" page; every other refusal gets the 401 sign-in page. */
export const COULD_NOT_FINISH_REFUSALS = new Set([
	"framed",
	"not_top_level",
	"state_missing",
	"state_mismatch",
]);

/** Only the known parameters, and only when each is a single string. */
function loginParams(source: unknown): LtiLoginParams {
	const params: LtiLoginParams = {};
	if (typeof source !== "object" || source === null) return params;
	for (const name of LOGIN_PARAMS) {
		const value = (source as Record<string, unknown>)[name];
		if (typeof value === "string") params[name] = value;
	}
	return params;
}

/**
 * Only the path and query of `target_link_uri`, and only on our origin.
 * A path like `//host` or `/\host` would leave the origin as a
 * Location header, so anything but one `/` then a path character is `/`.
 */
export function targetPath(uri: string, publicUrl: string): string {
	if (!isOnOrigin(uri, publicUrl)) return "/";
	const url = new URL(uri);
	const path = `${url.pathname}${url.search}`;
	return /^\/[^/\\]/.test(path) ? path : "/";
}

/** LTI 1.3 login initiation, launch, and the tool keyset (ADR 0025). */
export function registerLtiRoutes(
	app: FastifyInstance,
	{ db, config, lti }: ServerDeps,
): void {
	const auth = toAuthOptions(config);
	const publicUrl = config.PUBLIC_URL;
	const keySets = createKeySetSource(auth.outboundProxyUrl);
	const jwks = toolJwks(lti?.toolKeyPem ?? null);

	// Any page may frame login and launch: framed, they only render the
	// new-tab or refusal page and grant nothing. The login form posts only
	// to us or a registered platform's authorization endpoint.
	const origins = [
		...new Set(lti?.platforms.map((p) => new URL(p.authLoginUrl).origin)),
	];
	const cspFor = (frameAncestors: string) =>
		ltiCsp({
			formAction: `'self' ${origins.join(" ")}`.trim(),
			frameAncestors,
		});
	const csp = cspFor("*");
	const jwksCsp = cspFor("'none'");

	function notFound(reply: FastifyReply) {
		return sendError(reply, 404, "NOT_FOUND", "Not found.");
	}

	function html(reply: FastifyReply, status: number, body: string) {
		return reply.status(status).type("text/html; charset=utf-8").send(body);
	}

	async function audit(
		action: string,
		actor: string,
		target: string,
		result: string,
		metadata: Record<string, unknown>,
	): Promise<void> {
		await recordAudit(db, { actor, target, action, result, metadata: metadata });
	}

	/**
	 * Refuse a launch with a log line carrying the reason code only. A frame,
	 * a request that is not a top-level document, or a missing state is
	 * anyone's unauthenticated request, so it is not audited; every other
	 * refusal is.
	 */
	async function refuseLaunch(
		request: FastifyRequest,
		reply: FastifyReply,
		reason: string,
		platform: LtiPlatform | null,
	) {
		request.log.info({ reason }, "lti launch refused");
		if (!UNAUDITED_REFUSALS.has(reason)) {
			await audit("auth.login", "unknown", "unknown", "failed", {
				method: "lti",
				...(platform ? { platform: platform.name } : {}),
				reason,
				...requestMetadata(request),
			});
		}
		const stateProblem = COULD_NOT_FINISH_REFUSALS.has(reason);
		return html(
			reply,
			stateProblem ? 400 : 401,
			page(
				"Portikus could not open",
				stateProblem ? COULD_NOT_FINISH : COULD_NOT_SIGN_IN,
			),
		);
	}

	/**
	 * The course and this user's membership in it, added or refreshed in one
	 * transaction. Every launch moves the course's `updated_at`, which tells a
	 * roster sync fetched before it that its roster is stale. A launch without
	 * the roster claim keeps the stored roster URL. A member an instructor
	 * removed stays removed (ADR 0058). Returns whether the launch may land in
	 * the course's content: false for a removed member, or for a student in a
	 * closed course.
	 */
	async function recordMembership(
		launch: LtiLaunch,
		userId: string,
		now: string,
	): Promise<boolean> {
		const context = launch.context;
		if (!context) return true;
		return db.transaction().execute(async (trx) => {
			const course = await trx
				.insertInto("lti_contexts")
				.values({
					platform_issuer: launch.platform.issuer,
					context_id: context.id,
					title: context.title,
					platform_name: launch.platform.name,
					platform_client_id: launch.platform.clientId,
					nrps_url: launch.membershipsUrl,
				})
				.onConflict((oc) =>
					oc.columns(["platform_issuer", "context_id"]).doUpdateSet((eb) => ({
						title: context.title,
						platform_name: launch.platform.name,
						platform_client_id: launch.platform.clientId,
						nrps_url: eb.fn.coalesce(
							"excluded.nrps_url",
							sql<string | null>`lti_contexts.nrps_url`,
						),
						updated_at: now,
					})),
				)
				.returning(["id", "closed_at"])
				.executeTakeFirstOrThrow();
			const removal = await trx
				.selectFrom("lti_membership_removals")
				.select("user_id")
				.where("context_id", "=", course.id)
				.where("user_id", "=", userId)
				.executeTakeFirst();
			if (removal) return false;
			// The course row lock above keeps this read current until the write.
			const before = await trx
				.selectFrom("lti_memberships")
				.select("role")
				.where("context_id", "=", course.id)
				.where("user_id", "=", userId)
				.executeTakeFirst();
			await trx
				.insertInto("lti_memberships")
				.values({
					context_id: course.id,
					user_id: userId,
					role: launch.role,
					last_launch_at: now,
				})
				.onConflict((oc) =>
					oc
						.columns(["context_id", "user_id"])
						.doUpdateSet({ role: launch.role, last_launch_at: now }),
				)
				.execute();
			if (before && before.role !== launch.role) {
				// Ids and roles only (SPEC.md 24.11, ADR 0012).
				await recordAudit(trx, {
					actor: `user:${userId}`,
					target: userId,
					action: "course.role_changed",
					result: "ok",
					metadata: {
						contextId: course.id,
						from: before.role,
						to: launch.role,
						source: "launch",
					},
				});
			}
			// A closed course does not freeze its instructors (SPEC.md 5.2).
			return course.closed_at === null || launch.role === "instructor";
		});
	}

	/**
	 * Where a launch lands: a starter link's project, else its target (ADR
	 * 0058). A launch that may not reach the course's content lands on `/`,
	 * where the post-course gate decides what the person sees (SPEC.md 5.2).
	 */
	async function landing(
		request: FastifyRequest,
		launch: LtiLaunch,
		userId: string,
		inCourse: boolean,
	): Promise<string> {
		if (!inCourse) return "/";
		const starter =
			launch.kind === "resource_link"
				? starterFromCustom(launch.custom, config.projectTemplates)
				: null;
		if (starter === "invalid") {
			request.log.info({ reason: "starter_invalid" }, "lti starter ignored");
		}
		if (starter === null || starter === "invalid") {
			return targetPath(launch.targetLinkUri, publicUrl);
		}
		return `/?starter=${await saveStarterLaunch(db, userId, starter)}`;
	}

	async function login(request: FastifyRequest, reply: FastifyReply) {
		reply.header("content-security-policy", csp);
		if (!lti) return notFound(reply);
		const params = loginParams(request.method === "GET" ? request.query : request.body);
		if (isFramed(request)) return html(reply, 200, newTabPage(params));
		if (!isNavigation(request)) {
			request.log.info({ reason: "not_navigation" }, "lti login refused");
			return html(reply, 400, page("Portikus could not open", BAD_LOGIN));
		}

		const started = startLtiLogin(lti.platforms, publicUrl, params);
		if (!started.ok) {
			request.log.info({ reason: started.reason }, "lti login refused");
			return html(reply, 400, page("Portikus could not open", BAD_LOGIN));
		}
		await saveLoginState(db, {
			state: started.state,
			nonce: started.nonce,
			platformIssuer: started.platform.issuer,
			clientId: started.platform.clientId,
			targetLinkUri: started.targetLinkUri,
			deploymentId: started.deploymentId,
		});
		for (const name of staleLtiStateCookies(request.cookies)) {
			reply.clearCookie(name, ltiStateCookieOptions());
		}
		reply.setCookie(
			ltiStateCookieName(started.state),
			started.state,
			ltiStateCookieOptions(),
		);
		return reply.redirect(started.redirectUrl, 302);
	}

	app.get("/lti/login", login);
	app.post("/lti/login", login);

	app.post("/lti/launch", async (request, reply) => {
		reply.header("content-security-policy", csp);
		if (!lti) return notFound(reply);
		const platforms = lti.platforms;

		// Neither the frame case, a non-document request, nor a missing cookie
		// touches the state row, so the new tab can still finish the login.
		if (isFramed(request)) return refuseLaunch(request, reply, "framed", null);
		if (!isTopLevelDocument(request)) {
			return refuseLaunch(request, reply, "not_top_level", null);
		}
		const { formState, idToken, cookieState } = readLaunchForm(request, reply);
		const stateProblem = checkLaunchState(formState, cookieState);
		if (stateProblem) return refuseLaunch(request, reply, stateProblem, null);

		// Deleting the row first makes the state and its nonce single use;
		// no transaction is held open over the keyset fetch.
		const loginState = await consumeLoginState(db, formState ?? "");
		if (!loginState) return refuseLaunch(request, reply, "state_missing", null);
		const result = await validateLaunchToken({
			idToken,
			loginState,
			platforms,
			publicUrl,
			keySets,
		});
		if (!result.ok) return refuseLaunch(request, reply, result.reason, result.platform);

		const { launch } = result;
		// Deep Linking only picks what a course link opens: no account, no session (ADR 0058).
		if (launch.kind === "deep_linking") {
			const handle = await saveDeepLinkRequest(db, launch);
			request.log.info("lti deep linking picker shown");
			reply.header("cache-control", "no-store");
			return html(reply, 200, pickerPage(handle, config.projectTemplates));
		}
		const identity = await resolveIdentity(
			db,
			courseIssuer(launch.platform.issuer),
			launch.subject,
		);
		if (identity?.courseUserId)
			return linkedLaunch(
				request,
				reply,
				launch,
				identity.userId,
				identity.courseUserId,
			);

		return courseLaunch(request, reply, launch);
	});

	/**
	 * The launch form's state and token, and the state cookie of that one
	 * login, which is cleared as it is read.
	 */
	function readLaunchForm(request: FastifyRequest, reply: FastifyReply) {
		const form = (request.body ?? {}) as Record<string, unknown>;
		const formState = typeof form.state === "string" ? form.state : undefined;
		const idToken = typeof form.id_token === "string" ? form.id_token : "";
		// Each login has its own cookie; read and clear only this one.
		const cookieState = formState
			? readLtiStateCookie(request.cookies, formState)
			: undefined;
		if (formState)
			reply.clearCookie(ltiStateCookieName(formState), ltiStateCookieOptions());
		return { formState, idToken, cookieState };
	}

	/** A launch from a course identity with no linked SSO account signs in as the course account. */
	async function courseLaunch(
		request: FastifyRequest,
		reply: FastifyReply,
		launch: LtiLaunch,
	) {
		const signedIn = await completeSignIn(db, auth, reply, {
			identity: {
				issuer: courseIssuer(launch.platform.issuer),
				subject: launch.subject,
				email: launch.email,
				displayName: launch.displayName,
				preferredUsername: launch.username,
			},
			role: launch.role,
			method: "lti",
			loginMetadata: {
				method: "lti",
				platform: launch.platform.name,
				role: launch.role,
				...requestMetadata(request),
			},
			roleChangeMetadata: { source: "lti" },
		});
		if (!signedIn.ok) {
			request.log.info({ reason: "disabled" }, "lti launch refused");
			return html(reply, 403, page("Portikus could not open", NOT_AUTHORIZED));
		}
		const inCourse = await recordMembership(
			launch,
			signedIn.userId,
			new Date().toISOString(),
		);
		return reply.redirect(
			await landing(request, launch, signedIn.userId, inCourse),
			303,
		);
	}

	/**
	 * A launch from a linked course identity signs into the SSO account and
	 * refreshes only its membership: name, email and roles stay as they are
	 * (ADR 0026). Both accounts must be enabled, and it never starts an
	 * administrator session; every refusal comes before any membership write
	 * (SPEC.md 5.2, 24.13).
	 */
	async function linkedLaunch(
		request: FastifyRequest,
		reply: FastifyReply,
		launch: LtiLaunch,
		userId: string,
		courseUserId: string,
	) {
		const accounts = await db
			.selectFrom("users")
			.select(["id", "role", "disabled_at"])
			.where("id", "in", [userId, courseUserId])
			.execute();
		const user = accounts.find((one) => one.id === userId);
		const courseAccount = accounts.find((one) => one.id === courseUserId);
		const base = { method: "lti", platform: launch.platform.name };
		const actor = `user:${userId}`;
		const disabled =
			user?.disabled_at !== null
				? "disabled"
				: courseAccount?.disabled_at !== null
					? "course_account_disabled"
					: null;
		if (!user || disabled) {
			const reason = disabled ?? "disabled";
			await audit("auth.login", actor, userId, "denied", {
				...base,
				reason,
				linked: true,
				...requestMetadata(request),
			});
			request.log.info({ reason }, "lti launch refused");
			return html(reply, 403, page("Portikus could not open", NOT_AUTHORIZED));
		}
		if (user.role === "administrator") {
			await audit("auth.login", actor, userId, "denied", {
				...base,
				reason: "administrator",
				...requestMetadata(request),
			});
			request.log.info({ reason: "administrator" }, "lti launch refused");
			const link = `<p><a href="/auth/login" target="_top">Sign in with SSO</a></p>
`;
			return html(
				reply,
				403,
				page("Administrators sign in with SSO", ADMIN_BY_SSO, link),
			);
		}
		const inCourse = await recordMembership(launch, userId, new Date().toISOString());
		// The course identity is kept so this session may unlink it.
		await startSession(db, auth, reply, userId, { method: "lti", courseUserId });
		await audit("auth.login", actor, userId, "ok", {
			...base,
			role: launch.role,
			linked: true,
			...requestMetadata(request),
		});
		return reply.redirect(await landing(request, launch, userId, inCourse), 303);
	}

	app.get("/lti/jwks", async (_request, reply) => {
		reply.header("content-security-policy", jwksCsp);
		if (!lti) return notFound(reply);
		return reply.send(jwks);
	});
}
