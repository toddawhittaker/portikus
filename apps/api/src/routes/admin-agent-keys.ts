import { requireRole, requireUser } from "@portikus/auth";
import {
	type AgentKeyList,
	AgentKeyProvider,
	AgentKeyUploadRequest,
	type AgentKeyUploadResult,
	type AgentKeyUploadRow,
} from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { sealAgentKey } from "../agent-keys/store.js";
import {
	checkKeyRows,
	KeyFileError,
	keysInUse,
	readKeyFile,
} from "../agent-keys/upload.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError } from "../http.js";
import { sharedProviderKeys } from "../workspaces/launcher-env.js";

const RevokeParams = z.object({
	userId: z.string().uuid(),
	provider: AgentKeyProvider,
});

/**
 * Per-student coding-agent provider keys (SPEC.md sections 10.6 and 24.8):
 * list, upload a CSV of keys for one provider, and revoke. A key is sealed
 * and never leaves the API again except in its owner's own launch; the list
 * and audit rows hold only its last four characters. Browser only, with the
 * step-up window for upload and revoke; `ROUTE_POLICY` declares both.
 */
export function registerAdminAgentKeyRoutes(
	app: FastifyInstance,
	{ db, config }: ServerDeps,
): void {
	const adminOnly = { preHandler: requireRole("administrator") };

	app.get("/admin/agent-keys", adminOnly, async (_request, reply) => {
		const rows = await db
			.selectFrom("agent_provider_keys as k")
			.innerJoin("users as u", "u.id", "k.user_id")
			.select([
				"k.user_id",
				"k.provider",
				"k.key_hint",
				"k.issued_at",
				"u.display_name",
				"u.email",
			])
			.orderBy("u.display_name")
			.orderBy("k.provider")
			.execute();
		const body: AgentKeyList = {
			keys: rows.map((row) => ({
				userId: row.user_id,
				name: row.display_name,
				email: row.email,
				provider: row.provider as AgentKeyProvider,
				keyHint: row.key_hint,
				issuedAt: new Date(row.issued_at).toISOString(),
			})),
		};
		return reply.header("cache-control", "no-store").send(body);
	});

	app.post("/admin/agent-keys/upload", adminOnly, async (request, reply) => {
		const admin = requireUser(request);
		const body = parseOr400(
			AgentKeyUploadRequest,
			request.body ?? {},
			reply,
			"Send a provider and the file as text of at most 64 KB.",
		);
		if (!body) return reply;
		let fileRows: ReturnType<typeof readKeyFile>;
		try {
			fileRows = readKeyFile(body.csv);
		} catch (err) {
			if (!(err instanceof KeyFileError)) throw err;
			return sendError(reply, 400, "VALIDATION_FAILED", err.message);
		}
		const rows = await db.transaction().execute(async (trx) => {
			// The ai_settings row lock the built-in key save also takes: uploads
			// and that save run one at a time from the in-use read to the write,
			// so no key reaches two students or a student and the built-in AI
			// (SPEC.md sections 10.6 and 24.8).
			await trx
				.selectFrom("ai_settings")
				.select("id")
				.where("id", "=", 1)
				.forUpdate()
				.execute();
			const checked = await checkKeyRows(
				trx,
				body.provider,
				fileRows,
				await keysInUse(trx, config, body.provider, sharedProviderKeys()),
			);
			const out: AgentKeyUploadRow[] = [];
			for (const row of checked) {
				if (row.refused !== null) {
					out.push({
						...pick(row),
						outcome: "refused",
						keyHint: null,
						reason: row.refused,
					});
					continue;
				}
				const keyHint = row.key.slice(-4);
				const values = {
					key_sealed: sealAgentKey(config, row.userId, body.provider, row.key),
					key_hint: keyHint,
					issued_at: new Date(),
					issued_by: admin.id,
				};
				// One statement decides issued or replaced: a row a concurrent upload
				// inserted first makes this one an update (xmax is 0 on a fresh row).
				const { inserted } = await trx
					.insertInto("agent_provider_keys")
					.values({ user_id: row.userId, provider: body.provider, ...values })
					.onConflict((oc) => oc.columns(["user_id", "provider"]).doUpdateSet(values))
					.returning(sql<boolean>`(xmax = 0)`.as("inserted"))
					.executeTakeFirstOrThrow();
				// The hint only: the key and its sealed form never reach an audit row.
				await recordAudit(trx, {
					actor: `user:${admin.id}`,
					target: `user:${row.userId}`,
					action: "agent_key.issued",
					result: "ok",
					metadata: {
						provider: body.provider,
						keyHint,
						replaced: !inserted,
					},
				});
				out.push({
					...pick(row),
					outcome: inserted ? "issued" : "replaced",
					keyHint,
					reason: null,
				});
			}
			return out;
		});
		const result: AgentKeyUploadResult = { rows };
		return reply.header("cache-control", "no-store").send(result);
	});

	app.delete(
		"/admin/agent-keys/:userId/:provider",
		adminOnly,
		async (request, reply) => {
			const admin = requireUser(request);
			const params = parseOr400(RevokeParams, request.params, reply);
			if (!params) return reply;
			const deleted = await db.transaction().execute(async (trx) => {
				const row = await trx
					.deleteFrom("agent_provider_keys")
					.where("user_id", "=", params.userId)
					.where("provider", "=", params.provider)
					.returning("key_hint")
					.executeTakeFirst();
				if (!row) return false;
				await recordAudit(trx, {
					actor: `user:${admin.id}`,
					target: `user:${params.userId}`,
					action: "agent_key.revoked",
					result: "ok",
					metadata: { provider: params.provider, keyHint: row.key_hint },
				});
				return true;
			});
			if (!deleted)
				return sendError(reply, 404, "NOT_FOUND", "That key is not stored.");
			return reply.code(204).send();
		},
	);
}

function pick(row: { line: number; login: string }) {
	return { line: row.line, login: row.login };
}
