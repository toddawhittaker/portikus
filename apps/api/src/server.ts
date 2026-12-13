import websocket from "@fastify/websocket";
import { authPlugin } from "@portikus/auth";
import { type ApiError, HealthResponse } from "@portikus/contracts";
import { auditRequestId, isDatabaseUnavailable } from "@portikus/db";
import { quietLogController, registerRequestLogging } from "@portikus/observability";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { registerApiKeyGate } from "./api-keys/gate.js";
import { toAuthOptions } from "./auth-options.js";
import {
	registerCertificateEdge,
	registerCertificateEdgeRoutes,
} from "./certificate/edge.js";
import { NonceStore } from "./certificate/preflight.js";
import type { ServerDeps } from "./deps.js";
import { registerDexPasswordRelay } from "./dex-password-relay.js";
import { registerPagePolicy } from "./page-policy.js";
import { createBridgeForwards } from "./preview/bridge.js";
import { createPreviewRequestLimit } from "./preview/grants.js";
import { createListeningRegistry } from "./preview/registry.js";
import { createPreviewLookupCache } from "./preview/store.js";
import { fileWriteLimit, registerAnonymousLimit } from "./rate-limit.js";
import { registerRequestMetrics } from "./request-metrics.js";
import type { RootShellPipe } from "./root-shell/pipe.js";
import { ROUTE_POLICY, stepUpNeedOf } from "./route-policy.js";
import { registerAcceptableUseRoutes } from "./routes/acceptable-use.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerAdminAccountLinkRoutes } from "./routes/admin-account-links.js";
import { registerAdminAddressRoutes } from "./routes/admin-address.js";
import { registerAdminAgentKeyRoutes } from "./routes/admin-agent-keys.js";
import { registerAdminAiRoutes } from "./routes/admin-ai.js";
import { registerAdminAiUsageRoutes } from "./routes/admin-ai-usage.js";
import { registerAdminAlertRoutes } from "./routes/admin-alerts.js";
import { registerAdminAuditRoutes } from "./routes/admin-audit.js";
import { registerAdminBackupKeyRoutes } from "./routes/admin-backup-key.js";
import { registerAdminBackupRoutes } from "./routes/admin-backups.js";
import { registerAdminCertificateRoutes } from "./routes/admin-certificate.js";
import { registerAdminCourseRoutes } from "./routes/admin-courses.js";
import { registerAdminDexUserRoutes } from "./routes/admin-dex-users.js";
import { registerAdminDockerRoutes } from "./routes/admin-docker.js";
import { registerAdminEgressRoutes } from "./routes/admin-egress.js";
import { registerAdminHealthRoutes } from "./routes/admin-health.js";
import { registerAdminImageRoutes } from "./routes/admin-image.js";
import { registerAdminImportRoutes } from "./routes/admin-import.js";
import { registerAdminIncidentRoutes } from "./routes/admin-incident.js";
import { registerAdminInvitationRoutes } from "./routes/admin-invitations.js";
import { registerAdminLmsRoutes } from "./routes/admin-lms.js";
import { registerAdminLogRoutes } from "./routes/admin-logs.js";
import { registerAdminPackageRoutes } from "./routes/admin-packages.js";
import { registerAdminPricingRoutes } from "./routes/admin-pricing.js";
import { registerAdminProcessRoutes } from "./routes/admin-processes.js";
import { registerAdminProxyHostRoutes } from "./routes/admin-proxy-hosts.js";
import { registerAdminRestoreNoticeRoutes } from "./routes/admin-restore-notice.js";
import { registerAdminRootShellRoutes } from "./routes/admin-root-shell.js";
import { registerAdminSigninRoutes } from "./routes/admin-signin.js";
import { registerAdminSsoUserRoutes } from "./routes/admin-sso-users.js";
import { registerAdminWorkspaceRoutes } from "./routes/admin-workspaces.js";
import { registerAgentMeterRoutes } from "./routes/agent-meter.js";
import { registerAgentUsageRoutes } from "./routes/agent-usage.js";
import { registerApiKeyRoutes } from "./routes/api-keys.js";
import { registerAssistantRoutes } from "./routes/assistant.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerChatSocket } from "./routes/chat.js";
import { registerCheckHistoryRoutes } from "./routes/check-history.js";
import { registerCheckRoutes } from "./routes/checks.js";
import { registerCourseLiveHelpRoutes } from "./routes/course-live-help.js";
import { registerCourseLiveHelpPreviewRoutes } from "./routes/course-live-help-preview.js";
import { registerCourseRosterRoutes } from "./routes/course-roster.js";
import { registerCourseShareRoutes } from "./routes/course-shares.js";
import { registerCourseStuckRoutes } from "./routes/course-stuck.js";
import { registerCourseRoutes } from "./routes/courses.js";
import { registerFileSearchRoutes } from "./routes/file-search.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerGitSearchRoutes } from "./routes/git-search.js";
import { registerLanguageServerSocket } from "./routes/language-servers.js";
import { registerLinkRoutes } from "./routes/links.js";
import { registerLiveHelpRoutes } from "./routes/live-help.js";
import { registerLtiRoutes } from "./routes/lti.js";
import { registerLtiDeepLinkRoutes } from "./routes/lti-deep-link.js";
import { registerMaintenanceRoutes } from "./routes/maintenance.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerMeRoutes } from "./routes/me.js";
import { registerMePasswordRoutes } from "./routes/me-password.js";
import { registerMeSecondFactorRoutes } from "./routes/me-second-factor.js";
import { registerMeStepUpRoutes } from "./routes/me-step-up.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerOpenApiRoute } from "./routes/openapi.js";
import { registerPasswordResetRoutes } from "./routes/password-reset.js";
import { registerPreviewRoutes } from "./routes/preview.js";
import { previewRelayCheck, registerPreviewEdgeRoutes } from "./routes/preview-edge.js";
import { registerProcessRoutes } from "./routes/processes.js";
import { registerProjectEventsSocket } from "./routes/project-events.js";
import { registerProjectShareRoutes } from "./routes/project-shares.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerRecoveryRoutes } from "./routes/recovery.js";
import { registerReinstallNoteRoutes } from "./routes/reinstall-note.js";
import { registerTerminalQuestionRoutes } from "./routes/terminal-questions.js";
import { registerTerminalRoutes } from "./routes/terminals.js";
import { registerUsageRoutes } from "./routes/usage.js";
import { registerWorkspaceRoutes } from "./routes/workspaces.js";
import { registerWorkspaceSocket } from "./routes/ws.js";
import { createSecondFactorThrottle } from "./second-factor-throttle.js";
import { stepUpPreHandler } from "./sessions/step-up.js";
import {
	registerSigninThrottle,
	registerSigninThrottleRoute,
} from "./signin-throttle.js";
import { CounterUnavailable, registerCounterPrune } from "./stored-counter.js";
import { createWorkspaceHub } from "./workspaces/workspace-hub.js";
import { keepAlive } from "./ws-keepalive.js";

/** Build the control-plane HTTP server (SPEC.md §2.8, STACK.md §4). */
export function buildServer(deps: ServerDeps): FastifyInstance {
	// Caddy on loopback is the only proxy, so trust its X-Forwarded-For and
	// nothing else; request.ip is then the real client (SPEC.md §24.11).
	// Widened to Fastify's own logger type so the instance keeps its default
	// generic; a pino logger satisfies it.
	const loggerInstance: FastifyBaseLogger = deps.logger;
	const app = Fastify({
		loggerInstance,
		logController: quietLogController(),
		trustProxy: "127.0.0.1",
	});

	// One line per response, including every 4xx the routes send (ADR 0012).
	registerRequestLogging(app, { debugPaths: ["/health"] });
	registerRequestMetrics(app, { db: deps.db, logger: deps.logger });

	// A refused upgrade is answered with plain HTTP over a socket Fastify does
	// not track, so close it here or shutdown waits for it forever. Only that
	// case: a normal request may keep its connection alive.
	// A hijacked reply (an accepted upgrade) never reaches this hook.
	app.addHook("onResponse", async (request, reply) => {
		const upgrade = request.headers.upgrade;
		if (
			typeof upgrade === "string" &&
			upgrade.toLowerCase() === "websocket" &&
			reply.statusCode >= 400
		) {
			request.raw.socket.destroy();
		}
	});

	// These API paths are also browser page URLs, so a cached JSON reply
	// could stand in for the page on Back; never let one be stored.
	// Synchronous, like every onSend hook here: see registerRequestLogging.
	app.addHook("onSend", (request, reply, payload, done) => {
		const route = request.routeOptions.url ?? "";
		if (route.startsWith("/admin") || route === "/workspaces/:id") {
			reply.header("cache-control", "no-store");
		}
		done(null, payload);
	});

	registerPagePolicy(app);

	// Browser forms post urlencoded: the sign-out button, whose fields no
	// route reads, and the LTI login and launch. A form field named
	// `__proto__` is refused with 400, as the JSON parser refuses the same key
	// (SPEC.md section 24.1).
	app.addContentTypeParser(
		"application/x-www-form-urlencoded",
		{ parseAs: "string" },
		(_request, body, done) => {
			const fields = new URLSearchParams(body as string);
			if (fields.has("__proto__")) {
				done(
					Object.assign(new Error("Object contains forbidden prototype property"), {
						statusCode: 400,
						code: "FST_ERR_CTP_INVALID_BODY",
					}),
				);
				return;
			}
			done(null, Object.fromEntries(fields));
		},
	);

	// First of all, so an audit row any hook writes, a sign-in throttle's
	// refusal included, carries the request's ID (SPEC.md section 24.11).
	// Callback style, so the store covers the later hooks and the handler.
	app.addHook("onRequest", (request, _reply, done) => {
		auditRequestId.run(request.id, done);
	});
	// The cheap per-address count runs first, so a refused request reaches no
	// later count (SPEC.md section 24.13).
	const sessionGuard = registerAnonymousLimit(app, deps.config);
	// Before the auth plugin, so its hook runs first.
	const signinThrottle = registerSigninThrottle(app, deps);
	registerCounterPrune(app, { db: deps.db, logger: deps.logger });
	// One websocket per running workspace tells the control plane what is
	// listening inside it (BROWSER-HANDLING.md §11.1).
	const registry = createListeningRegistry({
		db: deps.db,
		config: deps.config,
		logger: deps.logger,
		...(deps.previewPollIntervalMs === undefined
			? {}
			: { pollIntervalMs: deps.previewPollIntervalMs }),
	});
	app.addHook("onReady", async () => registry.start());
	app.addHook("onClose", async () => registry.stop());

	// Caddy's certificate asks and pre-flight probes carry no session (SPEC.md 20.1).
	const nonces = new NonceStore();
	const rootShells = new Set<RootShellPipe>();
	registerCertificateEdge(app, { db: deps.db, config: deps.config, nonces, registry });

	// A key's address counts like a cookie's: an unknown key is anonymous
	// guessing, refused once the address is over the limit (SPEC.md section 24.13).
	app.register(authPlugin, {
		db: deps.db,
		auth: toAuthOptions(deps.config),
		...sessionGuard,
		apiKeys: {
			authorize: registerApiKeyGate(app, { db: deps.db }),
			beforeLookup: sessionGuard.beforeLookup,
			unknownKey: sessionGuard.unknownSession,
		},
	});

	// Registered before @fastify/websocket so it runs before that plugin's own
	// preClose, which drops the sockets without a status code.
	app.addHook("preClose", async () => {
		// Root shells end first, so their audit rows say api_stopped (ADR 0051).
		for (const pipe of rootShells) pipe.stop();
		const clients = app.websocketServer?.clients ?? [];
		await Promise.all(
			[...clients].map(
				(client) =>
					new Promise<void>((resolve) => {
						// Do not wait forever for a client that never answers.
						const timer = setTimeout(() => {
							client.terminate();
							resolve();
						}, 2000);
						client.once("close", () => {
							clearTimeout(timer);
							resolve();
						});
						client.close(1001, "server shutting down");
					}),
			),
		);
	});

	// One megabyte is the largest frame a browser may send us (SPEC.md §9.7).
	app.register(websocket, {
		options: { maxPayload: 1024 * 1024 },
		errorHandler(error, socket, request) {
			request.log.error(error);
			// On a protocol error such as an oversized frame, ws has already sent
			// its close (1009) and ends the socket itself, within its close
			// timeout. Destroying it now, with the rest of the frame unread, makes
			// the kernel send a reset that can discard that close: the browser
			// then heard 1006 (SPEC.md §24.2).
			if (socket.readyState === socket.CLOSING) return;
			socket.terminate();
		},
	});
	// Every socket this server accepts faces a browser, so each one is kept alive.
	app.after(() => {
		app.websocketServer.on("connection", (socket: WebSocket) => keepAlive(socket));
	});

	// Never let a driver or runtime message reach the client (SPEC.md §24, §27).
	app.setErrorHandler((error, request, reply) => {
		// Fastify's own client errors (too large, bad JSON, wrong type) keep
		// their 4xx status; they are the caller's fault, not ours.
		const status = (error as { statusCode?: unknown }).statusCode;
		const code = (error as { code?: unknown }).code;
		if (
			typeof status === "number" &&
			status >= 400 &&
			status < 500 &&
			typeof code === "string" &&
			code.startsWith("FST_")
		) {
			request.log.info({ code }, "request refused by fastify");
			const body: ApiError = {
				code: "VALIDATION_FAILED",
				message:
					status === 413
						? "The request body is too large."
						: "The request was not valid.",
			};
			return reply.status(status).send(body);
		}
		// A sign-in count that cannot be kept refuses the guess (ADR 0053).
		if (error instanceof CounterUnavailable) {
			request.log.error({ err: error.cause }, "sign-in counter store failed");
			const body: ApiError = {
				code: "SERVICE_BUSY",
				message: "The server is busy. Try again in a moment.",
			};
			return reply.status(503).send(body);
		}
		if (isDatabaseUnavailable(error)) {
			request.log.warn("no database connection was available");
			const body: ApiError = {
				code: "SERVICE_BUSY",
				message: "The server is busy. Try again in a moment.",
			};
			return reply.status(503).send(body);
		}
		request.log.error({ err: error }, "unhandled request error");
		const body: ApiError = {
			code: "INTERNAL",
			message: "An unexpected error occurred. Please try again.",
		};
		return reply.status(500).send(body);
	});

	// Unmatched routes answer in the same shape as every other error.
	app.setNotFoundHandler((_request, reply) => {
		const body: ApiError = { code: "NOT_FOUND", message: "Not found." };
		return reply.status(404).send(body);
	});

	// Layout saves announce on the workspace sockets of the same server.
	const workspaceHub = createWorkspaceHub();
	// One preview budget per user across the student and live help grant routes.
	const overPreviewLimit = createPreviewRequestLimit();
	// One bridge, so ending live help closes the forwards and preview relays
	// the preview routes opened.
	const bridge = createBridgeForwards({
		registry,
		logger: deps.logger,
		stillAllowed: previewRelayCheck(deps.db, deps.config),
	});
	app.addHook("onClose", async () => bridge.close());
	// One lookup cache, so a reset on the main origin drops what the edge cached.
	const lookups = createPreviewLookupCache(deps.db, deps.config);
	app.addHook("onClose", async () => lookups.close());
	const routeDeps = {
		...deps,
		registry,
		workspaceHub,
		overPreviewLimit,
		bridge,
		lookups,
	};

	// Every route lives inside this plugin, so an onRoute hook added after
	// buildServer returns still sees all of them (authz-matrix.test.ts).
	// One file-write count for the files and projects routes together.
	const limitFileWrites = fileWriteLimit(deps.config);
	// One wrong-code count for every route that checks a second factor.
	const secondFactorThrottle = createSecondFactorThrottle(deps.db, deps.logger);
	app.register(async (instance) => {
		// A listed sensitive action's step-up check runs after the route's own
		// preHandlers, so a role or a missing workspace is refused first (SPEC.md section 5.3).
		const stepUpChecked = new Set<string>();
		instance.addHook("onRoute", (route) => {
			const methods = Array.isArray(route.method) ? route.method : [route.method];
			const key = `${methods[0]} ${route.url}`;
			const need = stepUpNeedOf(ROUTE_POLICY[key]);
			if (methods.length !== 1 || need === null) return;
			const own = route.preHandler ?? [];
			route.preHandler = [
				...(Array.isArray(own) ? own : [own]),
				stepUpPreHandler(deps.db, need),
			];
			stepUpChecked.add(key);
		});
		// A listed action whose route the check never saw would run unguarded.
		instance.addHook("onReady", async () => {
			const missing = Object.keys(ROUTE_POLICY).filter(
				(key) => stepUpNeedOf(ROUTE_POLICY[key]) !== null && !stepUpChecked.has(key),
			);
			if (missing.length > 0) {
				throw new Error(
					`step-up routes without the step-up check: ${missing.join(", ")}`,
				);
			}
		});
		instance.get("/health", () => {
			const body: HealthResponse = {
				status: "ok",
				service: "api",
				uptimeSeconds: process.uptime(),
			};
			return HealthResponse.parse(body);
		});
		registerAuthRoutes(instance, deps);
		registerSigninThrottleRoute(instance);
		registerDexPasswordRelay(instance, {
			db: deps.db,
			config: deps.config,
			throttle: signinThrottle,
		});
		registerCertificateEdgeRoutes(instance);
		registerLtiRoutes(instance, deps);
		registerCourseRoutes(instance, routeDeps);
		registerCourseRosterRoutes(instance, deps);
		registerCourseShareRoutes(instance, deps);
		registerProjectShareRoutes(instance, deps);
		registerLiveHelpRoutes(instance, routeDeps, limitFileWrites);
		registerCourseLiveHelpRoutes(instance, routeDeps);
		registerCourseLiveHelpPreviewRoutes(instance, routeDeps);
		registerAgentUsageRoutes(instance, deps);
		registerCourseStuckRoutes(instance, deps);
		registerLtiDeepLinkRoutes(instance, deps);
		registerWorkspaceRoutes(instance, deps);
		registerWorkspaceSocket(instance, routeDeps);
		registerPreviewRoutes(instance, routeDeps);
		registerPreviewEdgeRoutes(instance, routeDeps);
		registerTerminalRoutes(instance, deps);
		registerTerminalQuestionRoutes(instance, deps);
		registerProjectRoutes(instance, routeDeps, limitFileWrites);
		registerRecoveryRoutes(instance, deps);
		registerFileRoutes(instance, deps, limitFileWrites);
		registerGitSearchRoutes(instance, deps);
		registerFileSearchRoutes(instance, deps);
		registerCheckRoutes(instance, deps);
		registerCheckHistoryRoutes(instance, deps);
		registerUsageRoutes(instance, deps);
		registerAgentMeterRoutes(instance, deps);
		registerProcessRoutes(instance, deps);
		registerProjectEventsSocket(instance, deps);
		registerLanguageServerSocket(instance, deps);
		registerChatSocket(instance, deps);
		registerMeRoutes(instance, deps);
		registerMePasswordRoutes(instance, deps);
		registerPasswordResetRoutes(instance, deps);
		registerMeSecondFactorRoutes(instance, deps, secondFactorThrottle);
		registerMeStepUpRoutes(instance, deps, secondFactorThrottle);
		registerAcceptableUseRoutes(instance, deps);
		registerNotificationRoutes(instance, deps);
		registerLinkRoutes(instance, deps, secondFactorThrottle);
		registerApiKeyRoutes(instance, deps, secondFactorThrottle);
		registerMcpRoutes(instance, deps);
		registerOpenApiRoute(instance, deps);
		registerAdminRoutes(instance, deps);
		registerAdminDexUserRoutes(instance, deps);
		registerAdminSsoUserRoutes(instance, deps);
		registerAdminInvitationRoutes(instance, deps);
		registerAdminImportRoutes(instance, deps);
		registerMaintenanceRoutes(instance, deps);
		registerAdminWorkspaceRoutes(instance, routeDeps);
		registerAdminProcessRoutes(instance, deps);
		registerAdminRootShellRoutes(instance, deps, rootShells);
		registerAdminEgressRoutes(instance, deps);
		registerAdminAuditRoutes(instance, routeDeps);
		registerAdminIncidentRoutes(instance, deps);
		registerAdminAgentKeyRoutes(instance, deps);
		registerAdminLogRoutes(instance, deps);
		registerAdminAlertRoutes(instance, deps);
		registerAdminHealthRoutes(instance, routeDeps);
		registerAdminBackupRoutes(instance, deps);
		registerAdminBackupKeyRoutes(instance, deps);
		registerAdminRestoreNoticeRoutes(instance, deps);
		registerAdminPackageRoutes(instance, deps);
		registerAdminImageRoutes(instance, deps);
		registerAdminCertificateRoutes(instance, deps, nonces, deps.certificateNet);
		registerAdminDockerRoutes(instance, deps);
		registerAdminAccountLinkRoutes(instance, deps);
		registerAdminProxyHostRoutes(instance, deps);
		registerAdminAiRoutes(instance, deps);
		registerAdminAiUsageRoutes(instance, deps);
		registerAdminPricingRoutes(instance, deps);
		registerAssistantRoutes(instance, deps);
		registerAdminLmsRoutes(instance, deps);
		registerAdminCourseRoutes(instance, routeDeps);
		registerAdminAddressRoutes(instance, deps, nonces, deps.certificateNet);
		registerAdminSigninRoutes(instance, deps);
		registerReinstallNoteRoutes(instance, deps);
	});

	return app;
}
