import { randomBytes } from "node:crypto";
import { type ApiKeyHooks, touchApiKey } from "@portikus/auth";
import type { ApiError } from "@portikus/contracts";
import { auditArrival, auditRequestId, type Database, recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import { operationByKey } from "../catalog/index.js";
import { apiKeyLimit } from "../rate-limit.js";
import { requestMetadata } from "../sessions/start-session.js";
import { riskWithinScope, scopeRequiredMessage } from "./scope.js";

/**
 * The scope gate for API key requests (SPEC.md sections 24.8 and 24.13). A
 * key may run only an operation the catalog exposes, and only one whose risk
 * its scope covers; every other route answers 403. Each key request counts
 * against the key's own limit and writes one `api_key.used` audit row. An MCP
 * request that runs an operation is the exception: the operation's row is its
 * one row (section 24.11), and the outer request's count is the call's one
 * count. A refusal by the per-key limit writes no row; a route's own 429 does.
 */

declare module "fastify" {
	interface FastifyRequest {
		/** Set once an MCP tool call has run an operation, whose own row then stands for the request. */
		ranOperation: boolean;
		/** Sent in process for an MCP call whose outer `/mcp` request already counted against the key. */
		mcpRun: boolean;
		/** Set only when the per-key limit refused the request, which then writes no audit row. */
		keyLimited: boolean;
	}
}

/**
 * Note that an MCP request ran an operation. The operation's own row (from
 * the route's gate, or from the runner when it refused) names what ran, so
 * the outer `POST /mcp` request writes none.
 */
export function markOperationRan(request: FastifyRequest): void {
	request.ranOperation = true;
}

/**
 * Marks the request the MCP runner sends in process for one tool call, whose
 * outer `POST /mcp` request already counted against the key's limit, so the
 * call is not counted twice (SPEC.md section 24.13). Like the assistant's
 * mark, its name and value are drawn at random when the process starts, so
 * nothing outside it can send the mark. It skips only the count: the key is
 * still looked up fresh, and the scope check and the route's own limits run.
 */
export const MCP_RUN_MARK = {
	header: `x-portikus-mcp-run-${randomBytes(8).toString("hex")}`,
	value: randomBytes(32).toString("hex"),
} as const;

/** Routes any valid key may reach whatever its scope: the MCP server and the OpenAPI document. */
const KEY_ROUTES: ReadonlySet<string> = new Set([
	"GET /mcp",
	"POST /mcp",
	"GET /openapi.json",
	"HEAD /openapi.json",
]);

/** The route a request matched, as `"METHOD url"`. */
function routeKeyOf(request: FastifyRequest): string {
	// An unmatched path has no route; the raw URL could carry anything, so it is not used.
	return `${request.method} ${request.routeOptions.url ?? ""}`;
}

/** What the request ran, for its audit row: the operation's name, or the route. */
function operationNameOf(request: FastifyRequest): string {
	const key = routeKeyOf(request);
	return operationByKey(key)?.name ?? key;
}

async function refuse(
	reply: FastifyReply,
	code: ApiError["code"],
	message: string,
): Promise<boolean> {
	const body: ApiError = { code, message };
	await reply.status(403).send(body);
	return false;
}

/**
 * Register the per-request audit row and return the `authorize` hook the auth
 * plugin calls for each request signed in by a key.
 */
export function registerApiKeyGate(
	app: FastifyInstance,
	deps: { db: Kysely<Database> },
): ApiKeyHooks["authorize"] {
	const { db } = deps;
	const allowKey = apiKeyLimit();
	app.decorateRequest("ranOperation", false);
	app.decorateRequest("mcpRun", false);
	app.decorateRequest("keyLimited", false);

	// Checked first and removed, so no route or later hook ever sees the mark.
	app.addHook("onRequest", async (request) => {
		request.mcpRun = request.headers[MCP_RUN_MARK.header] === MCP_RUN_MARK.value;
		delete request.headers[MCP_RUN_MARK.header];
	});

	// Written when the response is done, so it holds the status the caller got.
	app.addHook("onResponse", async (request, reply) => {
		const key = request.apiKey;
		const user = request.user;
		if (!key || !user) return;
		// The per-key limit logs its first refusal; a row for each would let a
		// runaway client fill the audit table at no cost to itself. Any other
		// 429, a route's own limit, is audited like any refusal.
		if (request.keyLimited) return;
		if (request.ranOperation) return;
		try {
			// The response may finish outside the request's context, so both are set again.
			await auditRequestId.run(request.id, () =>
				auditArrival.run({ via: "api_key", apiKeyId: key.id }, () =>
					recordAudit(db, {
						actor: `user:${user.id}`,
						target: user.id,
						action: "api_key.used",
						result:
							reply.statusCode < 400
								? "ok"
								: reply.statusCode < 500
									? "denied"
									: "failed",
						metadata: {
							operation: operationNameOf(request),
							status: reply.statusCode,
							...requestMetadata(request),
						},
					}),
				),
			);
		} catch (error) {
			request.log.error({ err: error }, "could not audit an API key request");
		}
	});

	return async function authorize(request, reply) {
		const key = request.apiKey;
		if (!key) return true;
		if (!request.mcpRun) {
			// Set before the limit runs, because its refusal can finish the
			// response, and so the audit hook, before the limit returns.
			request.keyLimited = true;
			if (!(await allowKey(request, reply))) return false;
			request.keyLimited = false;
		}
		const routeKey = routeKeyOf(request);
		if (!KEY_ROUTES.has(routeKey)) {
			// Not exposed, still waiting for its record, or no route at all.
			const operation = operationByKey(routeKey);
			if (!operation) {
				return refuse(
					reply,
					"NOT_AVAILABLE_TO_API_KEYS",
					"This action is not available to API keys.",
				);
			}
			if (!riskWithinScope(operation.risk, key.scope)) {
				return refuse(reply, "SCOPE_REQUIRED", scopeRequiredMessage(operation.risk));
			}
		}
		await touchApiKey(db, key.id);
		return true;
	};
}
