import { requireUser, sessionGate } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import {
	type ListeningService,
	type PreviewEmbeddableResponse,
	PreviewGrantRequest,
	parsePreviewHost,
	previewHost,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { recordActivity } from "../activity.js";
import { AgentCallError } from "../agent-client.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, sendWorkspaceNotFound } from "../http.js";
import { fromLoopback } from "../loopback.js";
import { bootstrapPagePolicy, previewPagePolicy } from "../page-policy.js";
import {
	createPreviewDeniedAudit,
	type PreviewDeniedReason,
} from "../preview/audit-throttle.js";
import { type BridgeForwards, parseBridgeUri } from "../preview/bridge.js";
import { previewCookieOptions } from "../preview/cookie.js";
import {
	type EmbeddableVerdict,
	probeEmbeddable,
	type UpstreamScheme,
} from "../preview/embeddable.js";
import {
	issuePreviewGrant,
	type PreviewRequestLimit,
	sendPreviewGrant,
} from "../preview/grants.js";
import {
	bootstrapPage,
	cookieBlockedPage,
	inactiveServicePage,
	missLimitPage,
	refusedPage,
	resetPage,
	signInPage,
	stoppedWorkspacePage,
	tooManyRequestsPage,
} from "../preview/pages.js";
import { portAllowed, requestHost } from "../preview/policy.js";
import type { ListeningRegistry } from "../preview/registry.js";
import {
	consumeGrant,
	createPreviewLookupCache,
	createPreviewSession,
	loadPreviewSession,
	type PreviewLookup,
	type PreviewSessionRow,
	previewAccess,
	previewTokenIssued,
	revokedForStoppedWorkspace,
	revokePreviewSession,
	revokeWorkspacePreviewSessions,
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

/** Portikus's wrapper page on the preview origin, which frames an embedded preview. */
const WRAPPER_PATH = "/__portikus/frame/";

/** RFC 6265 cookie-name characters, so nothing else reaches a header. */
const COOKIE_NAME = /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/;

/**
 * How long after an embedded bootstrap a framed request without the cookie
 * is taken to mean the browser refused it, rather than an ended session.
 */
const BLOCKED_COOKIE_WINDOW_MS = 60_000;
/** Bound on remembered bootstraps, so a flood cannot grow the map without end. */
const BLOCKED_COOKIE_MAX_ENTRIES = 10_000;

const IdParams = z.object({ id: z.string().uuid() });
const TicketQuery = z.object({ t: z.string().min(1).max(200) });
/** A port, wherever it arrives: in the path for one route, in the query for
 * another, and the same range either way. */
const PortInput = z.object({ port: z.coerce.number().int().min(1).max(65535) });

/** The status each agent refusal to stop a listener becomes. */
function stopStatusFor(code: string): number {
	if (code === "LISTENER_NOT_FOUND") return 404;
	if (code === "LISTENER_IS_SYSTEM" || code === "PROCESS_PROTECTED") return 403;
	if (code === "STOP_FAILED") return 409;
	return 502;
}

function stopMessageFor(code: string): string {
	if (code === "LISTENER_NOT_FOUND") return "Nothing is listening on that port";
	if (code === "LISTENER_IS_SYSTEM") return "That service belongs to the system";
	if (code === "PROCESS_PROTECTED") return "That process is protected";
	if (code === "STOP_FAILED") return "That service did not stop";
	return "The workspace did not answer";
}

/**
 * Preview grants, the bootstrap and reset endpoints on the preview host, and
 * the edge authorization subrequest (SPEC.md §14, §24.7;
 * BROWSER-HANDLING.md §9, §10, §11, §16, §17).
 */
export function registerPreviewRoutes(
	app: FastifyInstance,
	deps: ServerDeps & {
		registry: ListeningRegistry;
		overPreviewLimit: PreviewRequestLimit;
		bridge: BridgeForwards;
	},
): void {
	const { db, config, registry, overPreviewLimit, bridge } = deps;
	const cookieName = previewCookieName(config);
	const secure = config.PUBLIC_URL.startsWith("https:");
	// The Preview tab frames these pages, so they carry their own policy.
	const pagePolicy = previewPagePolicy(config.PUBLIC_URL);
	// Embedded bootstraps by preview host and client address, so a framed
	// request that arrives without the cookie just set can be told apart from
	// a session that ended (BROWSER-HANDLING.md §7.2).
	const recentEmbedded = new Map<
		string,
		{ at: number; workspaceId: string; port: number; liveHelp: boolean }
	>();
	const embeddedKey = (host: string, ip: string) => `${host}\n${addressKey(ip)}`;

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

	/** The page for a request with no preview cookie at all. */
	function noCookiePage(request: FastifyRequest, reply: FastifyReply, host: string) {
		const entry = recentEmbedded.get(embeddedKey(host, request.ip));
		const framed = request.headers["sec-fetch-dest"] === "iframe";
		if (!framed || !entry || Date.now() - entry.at >= BLOCKED_COOKIE_WINDOW_MS) {
			return page(reply, 401, signInPage());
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
	const deniedAudit = createPreviewDeniedAudit(db);
	const lookups = createPreviewLookupCache(db, config);
	const sessionCap = createCounter(PREVIEW_SESSION_CAP, PREVIEW_SESSION_CAP_WINDOW_MS);
	// Made-up preview cookies per address. Its own count, so one client's
	// misses never refuse another's sign-in (SPEC.md section 24.13).
	const cookieMisses = createAnonymousCounter(config);

	/**
	 * The framing probe running for a workspace, if any. One at a time per
	 * workspace, so a page cannot make the control plane hold a pile of
	 * outbound sockets open: a second call for the same port waits on the
	 * first and takes its answer, and one for another port waits its turn.
	 */
	const probes = new Map<
		string,
		{ port: number; answer: Promise<EmbeddableVerdict> }
	>();

	/**
	 * The workspaces with a stop already running. Stopping asks the agent to
	 * kill a process, so a second ask for the same workspace before the first
	 * answers could kill whatever took the port next.
	 */
	const stopping = new Set<string>();

	async function probeOnce(
		workspaceId: string,
		port: number,
		upstream: string,
		scheme: UpstreamScheme,
		host: string,
	): Promise<EmbeddableVerdict> {
		const running = probes.get(workspaceId);
		if (running) {
			// The catch is only so a failed probe does not reject this waiter
			// too; probeEmbeddable answers rather than throwing.
			const earlier = await running.answer.catch(
				(): EmbeddableVerdict => ({ embeddable: false, reason: "unreachable" }),
			);
			if (running.port === port) return earlier;
			return probeOnce(workspaceId, port, upstream, scheme, host);
		}
		const answer = probeEmbeddable(upstream, scheme, config.PUBLIC_URL, host).finally(
			() => {
				if (probes.get(workspaceId)?.answer === answer) probes.delete(workspaceId);
			},
		);
		probes.set(workspaceId, { port, answer });
		return answer;
	}

	/**
	 * The workspace fields the preview routes read, for its owner only. An
	 * administrator may see that a workspace exists but never open a student's
	 * preview (SPEC.md §24).
	 */
	async function previewWorkspace(id: string, userId: string) {
		const row = await db
			.selectFrom("workspaces")
			.select(["id", "label", "state", "agent_address"])
			.where("id", "=", id)
			.where("owner_user_id", "=", userId)
			.executeTakeFirst();
		return row ?? null;
	}

	/** What the workspace agent reports, plus the policy verdict. */
	function servicesOf(workspaceId: string): ListeningService[] {
		return registry.services(workspaceId);
	}

	app.get("/workspaces/:id/listening", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(IdParams, request.params, reply, "invalid workspace id");
		if (!params) return reply;
		const workspace = await previewWorkspace(params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}
		return reply.send({ services: servicesOf(params.id) });
	});

	/**
	 * Stop what holds a port inside the workspace (SPEC.md §18.2).
	 * Only the owner may ask; the agent decides whether the listener is the
	 * student's to stop, and its refusal is passed on unchanged.
	 */
	app.post("/workspaces/:id/listening/:port/stop", async (request, reply) => {
		const user = requireUser(request);
		const params = IdParams.safeParse(request.params);
		const port = PortInput.safeParse(request.params);
		if (!params.success || !port.success) {
			return sendError(reply, 400, "VALIDATION_FAILED", "invalid workspace id or port");
		}
		const workspace = await previewWorkspace(params.data.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}
		if (workspace.state !== "running") {
			return sendError(
				reply,
				409,
				"WORKSPACE_NOT_RUNNING",
				"The workspace is not running",
			);
		}
		// Stopping makes the control plane work on the student's behalf, just
		// as a grant or a probe does, so it comes out of the same budget.
		if (overPreviewLimit(user.id)) {
			request.log.warn(
				{ workspaceId: params.data.id },
				"stop listener rate limit reached",
			);
			return sendError(
				reply,
				429,
				"PREVIEW_RATE_LIMITED",
				"Too many previews were opened just now. Wait a moment.",
			);
		}
		if (stopping.has(params.data.id)) {
			return sendError(
				reply,
				409,
				"STOP_IN_PROGRESS",
				"A service in this workspace is already being stopped",
			);
		}
		stopping.add(params.data.id);
		try {
			await registry.stopListener(params.data.id, port.data.port);
		} catch (error) {
			if (error instanceof AgentCallError) {
				// The agent's stop codes are not ApiError codes, so this body is built by hand.
				return reply.status(stopStatusFor(error.code)).send({
					code: error.code,
					message: stopMessageFor(error.code),
				});
			}
			request.log.error({ err: error }, "stop listener failed");
			return sendError(reply, 502, "AGENT_UNAVAILABLE", "The workspace did not answer");
		} finally {
			stopping.delete(params.data.id);
		}
		return reply.send({ port: port.data.port, stopped: true });
	});

	app.post("/workspaces/:id/preview-grants", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(IdParams, request.params, reply, "invalid workspace id");
		if (!params) return reply;
		const body = parseOr400(
			PreviewGrantRequest,
			request.body,
			reply,
			"invalid grant request",
		);
		if (!body) return reply;

		const workspace = await previewWorkspace(params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}
		const payload = await issuePreviewGrant(deps, request, reply, {
			userId: user.id,
			workspace: { id: params.id, label: workspace.label, state: workspace.state },
			port: body.port,
			presentation: body.presentation,
			stoppedMessage: "Start the workspace before opening a preview",
		});
		return payload ? sendPreviewGrant(reply, payload) : reply;
	});

	/**
	 * Whether the application on this port allows being framed
	 * (BROWSER-HANDLING.md §12). A GET with no side effect, so no CSRF token
	 * is needed; the session and workspace ownership are still checked.
	 *
	 * The address probed comes from the workspace row and the listening
	 * registry, exactly as `/preview/authorize` takes it, never from the
	 * request — see apps/api/src/preview/embeddable.ts for why that makes
	 * server-side request forgery impossible here.
	 */
	app.get("/workspaces/:id/preview/embeddable", async (request, reply) => {
		const user = requireUser(request);
		const params = IdParams.safeParse(request.params);
		const query = PortInput.safeParse(request.query);
		if (!params.success || !query.success) {
			return sendError(reply, 400, "VALIDATION_FAILED", "invalid workspace or port");
		}
		const workspace = await previewWorkspace(params.data.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}
		const port = query.data.port;
		if (!portAllowed(config, port)) {
			return sendError(
				reply,
				403,
				"PREVIEW_PORT_NOT_ALLOWED",
				`Port ${port} cannot be previewed`,
			);
		}
		if (overPreviewLimit(user.id)) {
			request.log.warn(
				{ workspaceId: params.data.id },
				"preview probe rate limit reached",
			);
			return sendError(
				reply,
				429,
				"PREVIEW_RATE_LIMITED",
				"Too many previews were opened just now. Wait a moment.",
			);
		}

		const unreachable: PreviewEmbeddableResponse = {
			embeddable: false,
			reason: "unreachable",
		};
		const address = workspace.agent_address;
		const service = registry.service(params.data.id, port);
		if (
			workspace.state !== "running" ||
			!address ||
			!service ||
			(service.previewReachability !== "reachable" &&
				service.previewReachability !== "forwarded")
		) {
			return reply.header("cache-control", "no-store").send(unreachable);
		}

		// The Preview tab's first look is when the agent learns whether the
		// port speaks TLS.
		const settled =
			(await registry.serviceWithProtocol(params.data.id, port)) ?? service;
		// Asked as the preview host, because a development server that checks
		// `Host` refuses only the name the student's browser would use.
		const verdict = await probeOnce(
			params.data.id,
			port,
			`${address}:${port}`,
			upstreamScheme(settled.protocolHint),
			previewHost(workspace.label, port, config.PREVIEW_SUFFIX),
		);
		return reply.header("cache-control", "no-store").send(verdict);
	});

	// jscpd:ignore-start -- each route spells out its own checks, in order.
	app.post("/workspaces/:id/preview/reset", async (request, reply) => {
		const user = requireUser(request);
		const params = parseOr400(IdParams, request.params, reply, "invalid workspace id");
		if (!params) return reply;
		const workspace = await previewWorkspace(params.id, user.id);
		if (!workspace) {
			return sendWorkspaceNotFound(reply);
		}
		await revokeWorkspacePreviewSessions(db, params.id);
		// A reset in this process takes effect at once, not two seconds late.
		lookups.clear();
		await bridge.closeForWorkspace(params.id);
		for (const service of servicesOf(params.id)) {
			if (service.previewReachability !== "forwarded") continue;
			await registry.closeForward(params.id, service.port).catch(() => undefined);
		}
		return reply.status(204).send();
	});
	// jscpd:ignore-end

	// ── Preview host: Caddy proxies these two paths straight to the API ──

	app.get("/__portikus/bootstrap", async (request, reply) => {
		const host = requestHost(request.headers as Record<string, unknown>);
		const query = TicketQuery.safeParse(request.query);
		if (!host || !query.success) return page(reply, 403, refusedPage());
		// A host that does not parse cannot match a grant either, but checking
		// here keeps a malformed name away from the database.
		if (parsePreviewHost(host, config.PREVIEW_SUFFIX) === null) {
			return page(reply, 403, refusedPage());
		}

		const grant = await consumeGrant(db, query.data.t, host);
		if (!grant) return page(reply, 403, refusedPage());

		// A ticket is good only where it was meant to be opened (BROWSER-HANDLING.md
		// §9.1). The answer's frame-ancestors is what every browser enforces; this
		// header check is a tightening on top. A browser that sends no
		// Sec-Fetch-Dest is accepted.
		const dest = request.headers["sec-fetch-dest"];
		if (typeof dest === "string" && dest !== "") {
			const wanted = grant.presentation === "embedded" ? "iframe" : "document";
			if (dest !== wanted) return page(reply, 403, refusedPage());
		}

		const token = await createPreviewSession(db, {
			userId: grant.user_id,
			sessionId: grant.session_id,
			workspaceId: grant.workspace_id,
			port: grant.port,
			previewHost: grant.preview_host,
			liveHelpSessionId: grant.live_help_session_id,
		});

		if (grant.presentation === "embedded") {
			rememberEmbedded(embeddedKey(host, request.ip), {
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
				lookups.clear();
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
		if (!fromLoopback(request)) {
			return { refused: page(reply, 403, refusedPage()) };
		}

		const host = requestHost(request.headers as Record<string, unknown>);
		if (!host) return { refused: page(reply, 403, refusedPage()) };
		const parsed = parsePreviewHost(host, config.PREVIEW_SUFFIX);
		if (!parsed) return { refused: page(reply, 403, refusedPage()) };

		const token = request.cookies[cookieName];
		if (!token) return { refused: noCookiePage(request, reply, host) };
		// The rows may be up to two seconds old; every check below still runs
		// on each request (ADR 0034 rulings 10 and 11).
		const { session, user, workspace, liveHelp } = await lookups.get(token);
		if (!session) {
			return { refused: await refuseMissingSession(request, reply, token, host) };
		}

		// The preview session lives with the main one (BROWSER-HANDLING §9.2).
		if (!user || user.id !== session.user_id)
			return { refused: page(reply, 401, signInPage()) };
		// An account held at any session gate gets no preview (SPEC.md sections 5.1 and 5.3).
		if (sessionGate(user)) return { refused: page(reply, 403, refusedPage()) };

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

		if (!workspace.agent_address) {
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

		// The upstream comes from the workspace row and a port the registry
		// vouched for, never from anything the request carries (SPEC.md §24.7).
		return (
			reply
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

/** A page or Preview-iframe navigation the user started. */
function userNavigation(headers: Record<string, unknown>): boolean {
	const dest = headers["sec-fetch-dest"];
	return (
		(dest === "document" || dest === "iframe") && headers["sec-fetch-user"] === "?1"
	);
}

/** Only the agent's TLS probe makes an upstream HTTPS; anything else is HTTP. */
function upstreamScheme(protocolHint: string): UpstreamScheme {
	return protocolHint === "https" ? "https" : "http";
}
