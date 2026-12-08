import { requireRole } from "@portikus/auth";
import { AUDIT_PAGE_SIZE, type AuditPage, AuditQuery } from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import { auditRows } from "../admin/audit-rows.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400 } from "../http.js";

/** `GET /admin/audit` (SPEC.md §24.11, §26): one page of the audit trail, newest first. */
export function registerAdminAuditRoutes(
	app: FastifyInstance,
	{ db }: ServerDeps,
): void {
	app.get(
		"/admin/audit",
		{ preHandler: requireRole("administrator") },
		async (request, reply) => {
			const query = parseOr400(AuditQuery, request.query, reply, "invalid audit query");
			if (!query) return reply;
			const { before, ...filter } = query;
			// One extra row says whether another page follows.
			const rows = await auditRows(db, filter, before, AUDIT_PAGE_SIZE + 1);
			const events = rows.slice(0, AUDIT_PAGE_SIZE);
			const last = events.at(-1);
			const body: AuditPage = {
				events,
				nextBefore: rows.length > AUDIT_PAGE_SIZE && last ? last.id : null,
			};
			return reply.header("cache-control", "no-store").send(body);
		},
	);
}
