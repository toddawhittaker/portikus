import { requireRole, requireUser } from "@portikus/auth";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance } from "fastify";
import { refuseInstallAdminChange } from "../admin/install-admin.js";
import {
	disableUser,
	loadAdminUser,
	sendDisableRefusal,
	upstreamConnector,
} from "../admin/users.js";
import { revokeKeys } from "../api-keys/actions.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, UuidParam } from "../http.js";
import { requestMetadata } from "../sessions/start-session.js";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";

const NOT_UPSTREAM =
	"This account does not sign in through single sign-on or LDAP. A password account has its own Remove.";
const ALREADY_REMOVED = "This account was removed already.";

/**
 * Remove a single sign-on or LDAP account (SPEC.md sections 20.1, 24.13):
 * the safeguards of a local password's Remove, then the account's namespace
 * becomes one no provider has, so its identity never signs in again, no
 * carry-over binds it, and setup's guard no longer counts it. The row stays
 * and the workspace stays for an administrator to archive.
 */
export function registerAdminSsoUserRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db } = deps;

	app.post(
		"/admin/users/:id/remove",
		{ preHandler: requireRole("administrator") },
		async (request, reply) => {
			const actor = requireUser(request);
			const params = parseOr400(UuidParam, request.params, reply);
			if (!params) return reply;
			const id = params.id;
			const refused = await refuseInstallAdminChange(db, {
				request,
				reply,
				actorId: actor.id,
				targetId: id,
				action: "user.removed",
			});
			if (refused) return reply;
			const row = await db
				.selectFrom("users")
				.select(["oidc_issuer", "oidc_subject", "upstream_issuer"])
				.where("id", "=", id)
				.executeTakeFirst();
			if (!row) return sendError(reply, 404, "NOT_FOUND", "User not found");
			const connector = upstreamConnector(row);
			if (connector === null) {
				return sendError(reply, 400, "VALIDATION_FAILED", NOT_UPSTREAM);
			}
			if (row.upstream_issuer === REMOVED_NAMESPACE) {
				return sendError(reply, 409, "ACCOUNT_REMOVED", ALREADY_REMOVED);
			}
			const metadata = requestMetadata(request);
			const result = await disableUser(db, {
				actorId: actor.id,
				targetId: id,
				metadata,
				alsoInTransaction: async (trx) => {
					await revokeKeys(trx, { userId: id }, actor.id, {
						reason: "user_disabled",
						...metadata,
					});
					await trx
						.updateTable("users")
						.set({ upstream_issuer: REMOVED_NAMESPACE })
						.where("id", "=", id)
						.execute();
					await recordAudit(trx, {
						actor: `user:${actor.id}`,
						target: id,
						action: "user.removed",
						result: "ok",
						metadata: { connector, ...metadata },
					});
				},
			});
			if (!result.ok) return sendDisableRefusal(reply, result.reason);
			return loadAdminUser(deps, id);
		},
	);
}
