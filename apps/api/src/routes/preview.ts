import { requireUser } from "@portikus/auth";
import {
	type ListeningService,
	type PreviewEmbeddableResponse,
	PreviewGrantRequest,
	previewHost,
} from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AgentCallError } from "../agent-client.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, sendWorkspaceNotFound } from "../http.js";
import type { BridgeForwards } from "../preview/bridge.js";
import {
	type EmbeddableVerdict,
	probeEmbeddable,
	type UpstreamScheme,
	upstreamScheme,
} from "../preview/embeddable.js";
import {
	issuePreviewGrant,
	type PreviewRequestLimit,
	sendPreviewGrant,
} from "../preview/grants.js";
import { portAllowed } from "../preview/policy.js";
import type { ListeningRegistry } from "../preview/registry.js";
import { revokeWorkspacePreviewSessions } from "../preview/store.js";

const IdParams = z.object({ id: z.string().uuid() });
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
 * The main-origin preview routes: the owner's own session lists the
 * workspace's listening services, stops one, asks for a grant, probes
 * whether a port may be framed, and resets previews (SPEC.md §14.3, §18.2,
 * §24; BROWSER-HANDLING.md §9, §12). The preview-host edge routes live in
 * preview-edge.ts; `lookups` and `bridge` are the only state shared with it.
 */
export function registerPreviewRoutes(
	app: FastifyInstance,
	deps: ServerDeps & {
		registry: ListeningRegistry;
		overPreviewLimit: PreviewRequestLimit;
		bridge: BridgeForwards;
		lookups: { clear(): void };
	},
): void {
	const { db, config, registry, overPreviewLimit, bridge, lookups } = deps;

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
		// Only the address whose agent reported the listener is probed (SPEC.md 24.7).
		if (
			workspace.state !== "running" ||
			!address ||
			registry.address(params.data.id) !== address ||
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
}
