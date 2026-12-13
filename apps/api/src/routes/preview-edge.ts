import { sessionGate } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import {
	BOOTSTRAP_PATH,
	CLEAR_COOKIES_PATH,
	clearingHost,
	type ListeningService,
	type PreviewPresentation,
	parsePreviewHost,
	previewSiteIsSeparate,
	WRAPPER_PATH,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import { z } from "zod";
import { recordActivity } from "../activity.js";
import { AgentCallError } from "../agent-client.js";
import type { ServerDeps } from "../deps.js";
import { fromCaddy } from "../loopback.js";
import { bootstrapPagePolicy, previewPagePolicy } from "../page-policy.js";
import {
	createPreviewDeniedAudit,
	type PreviewDeniedReason,
} from "../preview/audit-throttle.js";
import {
	type BridgeForwards,
	parseBridgeUri,
	type RelayCheck,
	RelayLimitError,
	RelayListenError,
} from "../preview/bridge.js";
import { previewCookieOptions } from "../preview/cookie.js";
import { upstreamScheme } from "../preview/embeddable.js";
import {
	bootstrapPage,
	cookieBlockedPage,
	inactiveServicePage,
	missLimitPage,
	noCookiePage,
	refusedPage,
	resetPage,
	signInPage,
	stoppedWorkspacePage,
	tooManyRequestsPage,
	tooManyStreamsPage,
} from "../preview/pages.js";
import {
	portAllowed,
	previewOriginFor,
	requestHost,
	sameWorkspacePreviewOrigin,
} from "../preview/policy.js";
import type { ListeningRegistry } from "../preview/registry.js";
import {
	clearPreviewLookups,
	type createPreviewLookupCache,
	exchangeGrant,
	loadPreviewLookupsByIds,
	loadPreviewSession,
	type PreviewLookup,
	type PreviewSessionRow,
	previewAccess,
	previewTokenIssued,
	revokedForStoppedWorkspace,
	revokePreviewSession,
} from "../preview/store.js";
import {
	addressKey,
	check,
	createAnonymousCounter,
	createCounter,
} from "../rate-limit.js";

/** The preview-host cookie, `__Host-` prefixed wherever the site is https. */
function previewCookieName(config: ApiConfig): string {
	return config.PUBLIC_URL.startsWith("https:")
		? "__Host-portikus-preview"
		: "portikus-preview";
}

/** Authorized requests one preview session may make per window. */
export const PREVIEW_SESSION_CAP = 2000;
const PREVIEW_SESSION_CAP_WINDOW_MS = 10_000;

/** How long a preview refused at the connection limits is told to wait. */
const TOO_MANY_STREAMS_RETRY_SECONDS = 5;

/** RFC 6265 cookie-name characters, so nothing else reaches a header. */
const COOKIE_NAME = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;

/**
 * How long after an embedded bootstrap a framed request without the cookie
 * is taken to mean the browser refused it, rather than an ended session.
 */
const BLOCKED_COOKIE_WINDOW_MS = 60_000;
/** Bound on remembered bootstraps, so a flood cannot grow the map without end. */
const BLOCKED_COOKIE_MAX_ENTRIES = 10_000;

/**
 * The random code the Portikus page puts on an embedded bootstrap and on the
 * frame address that follows it, so only that frame can be told its cookie
 * was blocked (BROWSER-HANDLING.md §7.2).
 */
const FrameCode = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

const BootstrapQuery = z.object({
	t: z.string().min(1).max(200),
	b: FrameCode.optional(),
});

/**
 * The clearing page's address carries the destination preview host and a
 * ticket, and nothing else. The ticket may hold only the characters a ticket
 * is made of; the host is checked as a preview host by the route.
 */
const ClearCookiesQuery = z
	.object({
		h: z.string().max(253),
		t: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
	})
	.strict();

/**
 * The presentations a bootstrap request may spend a ticket for, from its
 * `Sec-Fetch-Dest` (BROWSER-HANDLING.md §9.1, §16.4). An embedded ticket is
 * spent by the Portikus page's own fetch, which no preview service worker
 * can answer; a tab's by the tab's navigation. A browser that sends no
 * header may spend either.
 */
function presentationsFor(dest: unknown): PreviewPresentation[] {
	if (dest === undefined || dest === "") return ["embedded", "top-level"];
	if (dest === "empty") return ["embedded"];
	if (dest === "document") return ["top-level"];
	return [];
}

/** The frame code in a forwarded request address, if it carries a well-formed one. */
function frameCodeOf(uri: unknown): string | null {
	const value = headerValue(uri);
	if (value === undefined) return null;
	let code: string | null;
	try {
		code = new URL(value, "http://preview.invalid").searchParams.get("b");
	} catch {
		return null;
	}
	return FrameCode.safeParse(code).success ? code : null;
}

/**
 * The preview-host edge: the bootstrap and reset endpoints on the preview
 * origin and the authorization subrequest Caddy makes for every request to
 * it (SPEC.md §14.3, §24.2-24.3, §24.7; BROWSER-HANDLING.md §9, §10, §11,
 * §16, §17; ADR 0018). Everything here answers a request that carries no
 * Portikus main-origin cookie. `bridge` is the only state shared with the
 * main-origin routes in preview.ts, and it comes in as a dependency.
 */
export function registerPreviewEdgeRoutes(
	app: FastifyInstance,
	deps: ServerDeps & {
		registry: ListeningRegistry;
		bridge: BridgeForwards;
		lookups: ReturnType<typeof createPreviewLookupCache>;
	},
): void {
	const { db, config, registry, bridge, lookups } = deps;
	const cookieName = previewCookieName(config);
	const secure = config.PUBLIC_URL.startsWith("https:");
	// The Preview tab frames these pages, so they carry their own policy.
	const pagePolicy = previewPagePolicy(config.PUBLIC_URL);
	// Embedded bootstraps by preview host and frame code, so the frame that
	// follows one, and only that frame, can tell a cookie the browser refused
	// from a session that ended (BROWSER-HANDLING.md §7.2). Another client,
	// even behind the same address, cannot know the code.
	const recentEmbedded = new Map<
		string,
		{ at: number; workspaceId: string; port: number; liveHelp: boolean }
	>();
	const embeddedKey = (host: string, code: string) => `${host}\n${code}`;

	function rememberEmbedded(
		key: string,
		entry: { workspaceId: string; port: number; liveHelp: boolean },
	): void {
		const now = Date.now();
		for (const [old, value] of recentEmbedded) {
			if (
				now - value.at < BLOCKED_COOKIE_WINDOW_MS &&
				recentEmbedded.size < BLOCKED_COOKIE_MAX_ENTRIES
			)
				break;
			recentEmbedded.delete(old);
		}
		recentEmbedded.delete(key);
		recentEmbedded.set(key, { at: now, ...entry });
	}

	/**
	 * The page for a request with no preview cookie at all: one refusal for
	 * everyone but the frame whose bootstrap just set the cookie.
	 */
	function withoutCookie(request: FastifyRequest, reply: FastifyReply, host: string) {
		const framed = request.headers["sec-fetch-dest"] === "iframe";
		const code = frameCodeOf(request.headers["x-forwarded-uri"]);
		const entry =
			code === null ? undefined : recentEmbedded.get(embeddedKey(host, code));
		if (!framed || !entry || Date.now() - entry.at >= BLOCKED_COOKIE_WINDOW_MS) {
			return page(reply, 401, noCookiePage(config.PUBLIC_URL));
		}
		// A live-help preview is opened from the instructor's page, not this route.
		const openUrl = entry.liveHelp
			? null
			: `${config.PUBLIC_URL.replace(/\/$/, "")}/workspaces/${entry.workspaceId}/preview/${entry.port}/open`;
		return page(reply, 401, cookieBlockedPage(openUrl));
	}

	/** Send a Portikus-owned page. Nothing from the request is echoed. */
	function page(
		reply: FastifyReply,
		status: number,
		html: string,
		policy = pagePolicy,
	): FastifyReply {
		return reply
			.status(status)
			.header("content-type", "text/html; charset=utf-8")
			.header("content-security-policy", policy)
			.header("cache-control", "no-store")
			.header("referrer-policy", "no-referrer")
			.send(html);
	}
	/** The preview's workspace, or the gateway, has as many connections open as it may. */
	function tooManyStreams(reply: FastifyReply): FastifyReply {
		reply.header("retry-after", String(TOO_MANY_STREAMS_RETRY_SECONDS));
		return page(reply, 503, tooManyStreamsPage());
	}
	const deniedAudit = createPreviewDeniedAudit(db);
	const sessionCap = createCounter(PREVIEW_SESSION_CAP, PREVIEW_SESSION_CAP_WINDOW_MS);
	// Made-up preview cookies per address. Its own count, so one client's
	// misses never refuse another's sign-in (SPEC.md section 24.13).
	const cookieMisses = createAnonymousCounter(config);

	// ── Preview host: Caddy proxies these two paths straight to the API ──

	app.get(BOOTSTRAP_PATH, async (request, reply) => {
		const host = requestHost(config, request.headers as Record<string, unknown>);
		const query = BootstrapQuery.safeParse(request.query);
		if (!host || !query.success) return page(reply, 403, refusedPage());
		// A host that does not parse cannot match a grant either, but checking
		// here keeps a malformed name away from the database.
		if (parsePreviewHost(host, config.PREVIEW_SUFFIX) === null) {
			return page(reply, 403, refusedPage());
		}

		// A ticket is good only where it was meant to be opened (BROWSER-HANDLING.md
		// §9.1), and only a successful exchange spends it.
		const exchanged = await exchangeGrant(
			db,
			query.data.t,
			host,
			presentationsFor(request.headers["sec-fetch-dest"]),
		);
		if (!exchanged) return page(reply, 403, refusedPage());
		const { grant, token } = exchanged;

		if (grant.presentation === "embedded" && query.data.b !== undefined) {
			rememberEmbedded(embeddedKey(host, query.data.b), {
				workspaceId: grant.workspace_id,
				port: grant.port,
				liveHelp: grant.live_help_session_id !== null,
			});
		}
		reply.setCookie(
			cookieName,
			token,
			previewCookieOptions(request.headers, grant.presentation === "embedded", secure),
		);
		return page(
			reply,
			200,
			bootstrapPage(grant.presentation === "embedded" ? WRAPPER_PATH : "/"),
			bootstrapPagePolicy(config.PUBLIC_URL, grant.presentation),
		);
	});

	/**
	 * Clear the browser data this preview origin holds
	 * (BROWSER-HANDLING.md §16.4).
	 *
	 * The answer is the same with or without a valid preview cookie: 200 with
	 * `Clear-Site-Data: "storage"`, which drops the origin's storage and its
	 * service worker registrations. A caller with no session can therefore do
	 * no more than clear its own browser's data for this one origin; the
	 * server-side session is revoked only when a real cookie came with the
	 * request.
	 *
	 * "cookies" must never be added to that list. Browsers apply the cookies
	 * directive to the whole registrable domain, not just this origin, and in
	 * a same-site deployment the preview hosts and the Portikus host share
	 * that domain — so it would delete the student's `__Host-portikus-session`
	 * cookie and sign them out of Portikus. The cookies this origin does own
	 * are expired one by one instead: the fetch is made with credentials, so
	 * the request carries the preview origin's cookies, and Caddy strips only
	 * the Portikus preview cookie before the API sees it. Every name that
	 * arrives is sent back expired, which clears the student application's
	 * own cookies without touching the Portikus session.
	 *
	 * Only cookies the application set on the path `/` are cleared. One set on
	 * a narrower path, or for a parent domain, survives; nothing the request
	 * carries says which it was.
	 *
	 * Portikus calls this from its own page rather than from inside the
	 * preview frame, because an application's service worker can answer a
	 * navigation made by the frame but not a request from a document it does
	 * not control.
	 */
	app.get("/__portikus/reset", async (request, reply) => {
		const token = request.cookies[cookieName];
		if (token) {
			const session = await loadPreviewSession(db, token);
			if (session) {
				await revokePreviewSession(db, session.id);
				clearPreviewLookups();
				await bridge.closeForSession(session.id);
			}
		}
		// Reset comes from the Portikus page, so a cross-site request is clearing
		// cookies set inside an embedded preview, which are partitioned; an
		// expiry is ignored unless it carries the same attributes.
		const own = previewCookieOptions(request.headers, true, secure);
		const attributes = own.partitioned
			? "; Secure; SameSite=None; Partitioned"
			: secure
				? "; Secure"
				: "";
		for (const name of Object.keys(request.cookies)) {
			if (name === cookieName) continue;
			// Anything that is not a cookie name is dropped rather than echoed
			// into a response header.
			if (!COOKIE_NAME.test(name)) continue;
			reply.header("set-cookie", `${name}=; Path=/; Max-Age=0${attributes}`);
		}
		return reply
			.clearCookie(cookieName, own)
			.header("clear-site-data", '"storage"')
			.header("content-type", "text/html; charset=utf-8")
			.header("content-security-policy", pagePolicy)
			.header("cache-control", "no-store")
			.header("referrer-policy", "no-referrer")
			.status(200)
			.send(resetPage());
	});

	// Decided once: whether the whole preview domain may be cleared without
	// touching the Portikus session (SPEC.md §24.3).
	const clearsPreviewDomain = previewSiteIsSeparate(
		new URL(config.PUBLIC_URL).hostname,
		config.PREVIEW_SUFFIX,
	);

	/**
	 * The stop a helper's tab makes on the way to a different student's
	 * preview (SPEC.md §24.3, BROWSER-HANDLING.md §7.4). Previews under one
	 * registrable domain are one site to browsers, so a cookie one student's
	 * application planted on the whole domain would reach the next student's.
	 * `Clear-Site-Data: "cookies"` applies to that whole domain, so it is
	 * sent only when the Portikus host is on a different site; otherwise it
	 * would sign the helper out. Student responses may never carry it.
	 *
	 * It answers only on the clearing host, where no student content is ever
	 * served, so no student service worker can answer the navigation instead.
	 * It clears only for a top-level navigation from another site, so a
	 * preview page cannot wipe every preview cookie with a background request
	 * or by sending its own tab here.
	 *
	 * The ticket is not looked up or spent here, so every caller gets the
	 * same page. The page sends the tab on to the destination's bootstrap, by
	 * an address built only from the checked host and the ticket.
	 */
	app.get(CLEAR_COOKIES_PATH, async (request, reply) => {
		const host = requestHost(config, request.headers as Record<string, unknown>);
		const query = ClearCookiesQuery.safeParse(request.query);
		if (
			host !== clearingHost(config.PREVIEW_SUFFIX) ||
			!query.success ||
			parsePreviewHost(query.data.h, config.PREVIEW_SUFFIX) === null
		) {
			return page(reply, 403, refusedPage());
		}
		const headers = request.headers as Record<string, unknown>;
		if (clearsPreviewDomain && crossSiteNavigation(headers)) {
			reply.header("clear-site-data", '"cookies"');
		}
		const destination = previewOriginFor(config, query.data.h.toLowerCase());
		return page(
			reply,
			200,
			bootstrapPage(
				`${destination}${BOOTSTRAP_PATH}?t=${encodeURIComponent(query.data.t)}`,
			),
			bootstrapPagePolicy(config.PUBLIC_URL, "top-level"),
		);
	});

	// ── The edge authorization subrequest (ADR 0018, BROWSER-HANDLING §10) ──

	/**
	 * Whether this address has sent too many made-up cookies this window;
	 * when it has, the refusal is logged once and given a retry time.
	 */
	function overMissLimit(
		request: FastifyRequest,
		reply: FastifyReply,
		address: string,
	): boolean {
		const misses = cookieMisses.peek(address);
		if (misses.count < cookieMisses.limit) return false;
		if (!misses.reported) {
			misses.reported = true;
			request.log.warn({ address }, "preview cookie miss limit reached");
		}
		reply.header("retry-after", String(cookieMisses.retryAfterSeconds(misses)));
		return true;
	}

	/**
	 * The first authorize steps: the caller is Caddy, the host is a preview
	 * host, and the cookie names a live session of an ungated user that is
	 * under its request cap.
	 */
	async function signedInPreview(
		request: FastifyRequest,
		reply: FastifyReply,
	): Promise<AuthorizeStep<SignedInPreview>> {
		// Only Caddy on this machine may ask. The peer address is used, not
		// request.ip, which trustProxy would let a forwarded header move.
		if (!fromCaddy(request)) {
			return { refused: page(reply, 403, refusedPage()) };
		}

		const host = requestHost(config, request.headers as Record<string, unknown>);
		if (!host) return { refused: page(reply, 403, refusedPage()) };
		const parsed = parsePreviewHost(host, config.PREVIEW_SUFFIX);
		if (!parsed) return { refused: page(reply, 403, refusedPage()) };

		const token = request.cookies[cookieName];
		if (!token) return { refused: withoutCookie(request, reply, host) };
		// The rows may be up to two seconds old; every check below still runs
		// on each request (ADR 0034 rulings 10 and 11).
		const { session, user, workspace, liveHelp } = await lookups.get(token);
		if (!session) {
			return { refused: await refuseMissingSession(request, reply, token, host) };
		}

		const userRefusal = sessionUserRefusal(session, user);
		if (userRefusal === "ended") return { refused: page(reply, 401, signInPage()) };
		if (userRefusal === "gated") return { refused: page(reply, 403, refusedPage()) };

		if (overSessionCap(request, reply, session)) {
			return { refused: page(reply, 429, tooManyRequestsPage()) };
		}
		return { ok: { host, parsed, session, workspace, liveHelp } };
	}

	/** The refusal for a cookie that names no live preview session. */
	async function refuseMissingSession(
		request: FastifyRequest,
		reply: FastifyReply,
		token: string,
		host: string,
	): Promise<FastifyReply> {
		const address = addressKey(request.ip);
		// Past the limit a guess costs only the one session query, and a real
		// cookie from the same network still works (SPEC.md section 24.13).
		if (overMissLimit(request, reply, address)) {
			return page(reply, 429, missLimitPage());
		}
		// A revoked or expired cookie was real; only a made-up one counts.
		if (!(await previewTokenIssued(db, token))) cookieMisses.hit(address);
		// Stopping revokes the sessions; the more specific cause wins.
		if (await revokedForStoppedWorkspace(db, token, host)) {
			return page(reply, 503, stoppedWorkspacePage());
		}
		return page(reply, 401, signInPage());
	}

	/**
	 * Whether this session is past its request cap: a runaway page is held to
	 * 2,000 requests per 10 seconds. The first refusal is logged, and every
	 * one is given a retry time.
	 */
	function overSessionCap(
		request: FastifyRequest,
		reply: FastifyReply,
		session: PreviewSessionRow,
	): boolean {
		const capped = check(sessionCap, session.id);
		if (capped.allowed) return false;
		if (capped.firstRefusal) {
			request.log.warn(
				{ workspaceId: session.workspace_id, previewSessionId: session.id },
				"preview session request cap reached",
			);
		}
		reply.header("retry-after", String(capped.retryAfterSeconds));
		return true;
	}

	/**
	 * The listening service the request reaches, after the bridge has opened
	 * a forward for a bridged port.
	 */
	async function reachableService(
		request: FastifyRequest,
		reply: FastifyReply,
		session: PreviewSessionRow,
		port: number,
		bridged: boolean,
	): Promise<AuthorizeStep<ListeningService>> {
		// Only this workspace's registry is consulted, so the bridge can never
		// reach another student's service (BROWSER-HANDLING.md §16.3).
		const service = registry.service(session.workspace_id, port);
		if (!service || service.previewReachability === "denied") {
			return { refused: page(reply, 503, inactiveServicePage(port)) };
		}
		if (!bridged) {
			// The session's own port got its forward when the grant was issued.
			if (service.previewReachability === "unknown") {
				return { refused: page(reply, 503, inactiveServicePage(port)) };
			}
		} else {
			// Every bridge request goes through the bridge, even when the port
			// is already reachable: that is how a second session using a
			// forward the bridge opened gets counted, so the forward outlives
			// whichever session ends first. A port that needs no forward costs
			// nothing here.
			try {
				await bridge.ensure(session.workspace_id, session.id, port);
			} catch (error) {
				request.log.warn(
					{
						workspaceId: session.workspace_id,
						port,
						code: error instanceof AgentCallError ? error.code : "INTERNAL",
					},
					"bridge forward could not be opened",
				);
				return { refused: page(reply, 503, inactiveServicePage(port)) };
			}
		}
		return { ok: service };
	}

	/** Refuse with 403 and audit it, throttled (SPEC.md §24.11). */
	async function denied(
		request: FastifyRequest,
		reply: FastifyReply,
		session: PreviewSessionRow,
		reason: PreviewDeniedReason,
	): Promise<FastifyReply> {
		try {
			await deniedAudit.record({
				workspaceId: session.workspace_id,
				userId: session.user_id,
				reason,
			});
		} catch (error) {
			request.log.warn({ err: error, reason }, "preview refusal was not audited");
		}
		return page(reply, 403, refusedPage());
	}

	/**
	 * The middle authorize steps: the session matches the host, the workspace
	 * is one the caller may preview and is running, and the port it reaches
	 * is allowed.
	 */
	async function previewTarget(
		request: FastifyRequest,
		reply: FastifyReply,
		{ host, parsed, session, workspace, liveHelp }: SignedInPreview,
	): Promise<
		AuthorizeStep<{
			workspace: NonNullable<PreviewLookup["workspace"]>;
			agentAddress: string;
			access: NonNullable<ReturnType<typeof previewAccess>>;
			port: number;
			bridged: boolean;
		}>
	> {
		const deny = async (reason: PreviewDeniedReason) => ({
			refused: await denied(request, reply, session, reason),
		});
		if (session.preview_host !== host) return deny("host_mismatch");
		if (session.port !== parsed.port) return deny("port_mismatch");
		if (!portAllowed(config, session.port)) return deny("port_not_allowed");

		if (!workspace) return deny("workspace_missing");
		const access = previewAccess({ session, workspace, liveHelp });
		if (!access) return deny("not_owner");
		if (workspace.label !== parsed.label) return deny("label_mismatch");
		if (workspace.state !== "running") {
			return { refused: page(reply, 503, stoppedWorkspacePage()) };
		}

		// The same-origin port bridge may name another port of this same
		// workspace (BROWSER-HANDLING.md §14, pattern 2). Anything else under
		// the reserved prefix is refused rather than quietly treated as the
		// session's own port.
		const headers = request.headers as Record<string, unknown>;
		const target = parseBridgeUri(headers["x-forwarded-uri"]);
		if (target.kind === "invalid") return deny("invalid_bridge_path");
		const port = target.kind === "port" ? target.port : session.port;
		if (!portAllowed(config, port)) return deny("port_not_allowed");

		// The address dialled must be the one whose agent reported the
		// listener, or a stale list could send this preview to another
		// workspace that now holds the address (SPEC.md 24.7).
		if (
			!workspace.agent_address ||
			registry.address(workspace.id) !== workspace.agent_address
		) {
			return { refused: page(reply, 503, inactiveServicePage(port)) };
		}
		return {
			ok: {
				workspace,
				agentAddress: workspace.agent_address,
				access,
				port,
				bridged: target.kind === "port",
			},
		};
	}

	app.get("/preview/authorize", async (request, reply) => {
		const signedIn = await signedInPreview(request, reply);
		if ("refused" in signedIn) return signedIn.refused;
		const { session } = signedIn.ok;
		const found = await previewTarget(request, reply, signedIn.ok);
		if ("refused" in found) return found.refused;
		const { workspace, agentAddress, access, port, bridged } = found.ok;
		const headers = request.headers as Record<string, unknown>;

		// A preview WebSocket must come from a preview page of this same
		// workspace, so another student's preview cannot ride this host's
		// cookie into it, while the student's own ports may talk to each other
		// (SPEC.md §24.3, BROWSER-HANDLING.md §16.1).
		// Caddy marks every upgrade, CONNECT included; a CONNECT counts even
		// without the mark, so the check cannot be lost to a missing header.
		const upgrade = headerValue(headers["x-portikus-upgrade"]);
		const isUpgrade =
			(upgrade !== undefined && upgrade !== "") ||
			headerValue(headers["x-forwarded-method"])?.toUpperCase() === "CONNECT";
		if (
			isUpgrade &&
			!sameWorkspacePreviewOrigin(config, headerValue(headers.origin), workspace.label)
		) {
			return denied(request, reply, session, "origin_mismatch");
		}

		// The friendly refusal at the connection limits; the relay's own
		// accept check is the hard bound (SPEC.md §24.7).
		if (bridge.full(workspace.id)) return tooManyStreams(reply);

		const reached = await reachableService(request, reply, session, port, bridged);
		if ("refused" in reached) return reached.refused;
		const service = reached.ok;

		// Only a user-started navigation of a page or the Preview iframe counts;
		// browsers set Sec-Fetch-User only then and scripts cannot forge it, so
		// self-reloads, assets and fetches never keep a workspace awake (ADR 0032).
		// The instructor never keeps the workspace awake (ADR 0063).
		if (access === "owner" && userNavigation(headers)) {
			await recordActivity(db, workspace.id);
		}

		// The gateway's first request for a port settles its protocol; later
		// ones read the cached answer.
		const settled =
			(await registry.serviceWithProtocol(session.workspace_id, port)) ?? service;

		// Every preview request goes through a relay this process can close
		// when the viewer's access ends, and that counts the connections open
		// to the workspace (SPEC.md §14.4, §24.7; ADR 0088).
		let relay: string;
		try {
			relay = await bridge.relay({
				sessionId: session.id,
				workspaceId: workspace.id,
				port,
				viewer: access,
				upstream: { host: agentAddress, port },
			});
		} catch (error) {
			// A relay that could not listen means the gateway is short of
			// connections for now, the same advice as the limits: retry soon.
			if (error instanceof RelayLimitError || error instanceof RelayListenError) {
				return tooManyStreams(reply);
			}
			// A session whose relays were closed on purpose has no route.
			return page(reply, 401, signInPage());
		}

		// The upstream comes from the workspace row and a port the registry
		// vouched for, never from anything the request carries (SPEC.md §24.7).
		// Caddy dials only the relay; it reads the upstream for its redirect
		// rewrite and the TLS server name.
		return (
			reply
				.header("x-portikus-relay", relay)
				.header("x-portikus-upstream", `${agentAddress}:${port}`)
				// Caddy speaks TLS to the upstream only when this says https (ADR 0041).
				.header("x-portikus-upstream-scheme", upstreamScheme(settled.protocolHint))
				.header("cache-control", "no-store")
				.status(200)
				.send()
		);
	});
}

/** An authorize step either refuses with a page or hands on what it found. */
type AuthorizeStep<T> = { refused: FastifyReply } | { ok: T };

type PreviewHostParts = NonNullable<ReturnType<typeof parsePreviewHost>>;

/** What the first authorize steps found for a signed-in preview request. */
type SignedInPreview = {
	host: string;
	parsed: PreviewHostParts;
	session: PreviewSessionRow;
	workspace: PreviewLookup["workspace"];
	liveHelp: PreviewLookup["liveHelp"];
};

/**
 * Why a preview session's user may no longer use it, or null when they may:
 * the preview session lives with the main one (BROWSER-HANDLING.md §9.2),
 * and an account held at any session gate gets no preview (SPEC.md §5.1,
 * §5.3). Authorize and the relay re-check both ask this.
 */
function sessionUserRefusal(
	session: PreviewSessionRow,
	user: PreviewLookup["user"],
): "ended" | "gated" | null {
	if (!user || user.id !== session.user_id) return "ended";
	if (sessionGate(user)) return "gated";
	return null;
}

/** A header's single value; a repeated header counts as its first. */
function headerValue(raw: unknown): string | undefined {
	const value = Array.isArray(raw) ? raw[0] : raw;
	return typeof value === "string" ? value : undefined;
}

/**
 * Which preview sessions may still reach their workspace as the viewer each
 * relay was opened for, read from the database uncached in one batch: the
 * same checks `/preview/authorize` makes, so the bridge's once-a-second
 * re-check closes a session's relays within 2 seconds of any of them failing
 * (SPEC.md §24.7).
 */
export function previewRelayCheck(
	db: Kysely<Database>,
	config: ApiConfig,
): (checks: RelayCheck[]) => Promise<Set<string>> {
	return async (checks) => {
		const lookups = await loadPreviewLookupsByIds(
			db,
			config,
			checks.map((check) => check.sessionId),
		);
		const allowed = new Set<string>();
		for (const { sessionId, viewer } of checks) {
			const lookup = lookups.get(sessionId);
			if (!lookup?.session) continue;
			if (sessionUserRefusal(lookup.session, lookup.user) !== null) continue;
			if (lookup.workspace?.state !== "running") continue;
			if (previewAccess(lookup) === viewer) allowed.add(sessionId);
		}
		return allowed;
	};
}

/**
 * A top-level navigation that did not come from the preview domain's own
 * site: `Sec-Fetch-Mode: navigate` with `Sec-Fetch-Dest: document`, or a
 * browser that sends neither, and a `Sec-Fetch-Site` that is not same-site
 * or same-origin (BROWSER-HANDLING.md §7.4).
 */
function crossSiteNavigation(headers: Record<string, unknown>): boolean {
	const mode = headerValue(headers["sec-fetch-mode"]);
	const dest = headerValue(headers["sec-fetch-dest"]);
	const navigation =
		(mode === "navigate" && dest === "document") ||
		(mode === undefined && dest === undefined);
	const site = headerValue(headers["sec-fetch-site"]);
	return navigation && site !== "same-site" && site !== "same-origin";
}

/** A page or Preview-iframe navigation the user started. */
function userNavigation(headers: Record<string, unknown>): boolean {
	const dest = headers["sec-fetch-dest"];
	return (
		(dest === "document" || dest === "iframe") && headers["sec-fetch-user"] === "?1"
	);
}
