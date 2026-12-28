import { WorkspaceUsage } from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { AGENT_TIMEOUT_MS, readAgentError, readJson } from "../agent-client.js";
import type { ServerDeps } from "../deps.js";
import { sendError } from "../http.js";
import {
	ownedScope,
	requireAgent,
	sendAgentError,
} from "../workspaces/project-scope.js";
import { agentUsagePath } from "../workspaces/usage-path.js";

/**
 * The workspace's CPU, memory, disk, network and processes (SPEC.md §18.2,
 * §18.3). Proxied like the listening list: only the owner gets through, and
 * the browser never reaches the agent. The sample and its command names are
 * not logged (STACK.md §15).
 */
export function registerUsageRoutes(app: FastifyInstance, deps: ServerDeps): void {
	const { db, config } = deps;

	app.get("/workspaces/:id/usage", async (request, reply) => {
		const scope = await ownedScope(db, config, request, reply);
		if (!scope) return;
		// A workspace in error may still have a live agent, and its figures
		// drive the error screen's meters and Docker cleanup (SPEC.md §28).
		const agent = scope.errorAgent ?? requireAgent(scope, reply);
		if (!agent) return;
		const path = await agentUsagePath(db, scope.workspaceId);
		let response: Response;
		try {
			response = await agent.fetchRaw("GET", path, {
				signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
			});
		} catch (error) {
			return sendAgentError(reply, error);
		}
		if (!response.ok) return sendAgentError(reply, await readAgentError(response));
		const parsed = WorkspaceUsage.safeParse(await readJson(response));
		if (!parsed.success) {
			// Paths only. The sample itself names processes and is never logged.
			request.log.error(
				{ issues: parsed.error.issues.map((issue) => issue.path.join(".")) },
				"the workspace agent sent usage the contract rejected",
			);
			return sendError(
				reply,
				503,
				"AGENT_UNAVAILABLE",
				"The workspace agent sent an answer we could not read.",
			);
		}
		return parsed.data;
	});
}
