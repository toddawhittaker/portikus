import { requireRole, requireUser } from "@portikus/auth";
import type { RestoreNoticeResponse } from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import type { ServerDeps } from "../deps.js";
import { dismissRestoreNotice, readRestoreNotice } from "../restore-notice.js";

const adminOnly = { preHandler: requireRole("administrator") };

/** The notice after a whole-server restore, and its dismissal (SPEC.md 24.9). */
export function registerAdminRestoreNoticeRoutes(
	app: FastifyInstance,
	{ db }: ServerDeps,
): void {
	app.get("/admin/restore-notice", adminOnly, async (_request, reply) => {
		const body: RestoreNoticeResponse = { notice: await readRestoreNotice(db) };
		return reply.header("cache-control", "no-store").send(body);
	});

	// Hiding the notice grants nothing, so it takes no step-up proof.
	app.post("/admin/restore-notice/dismiss", adminOnly, async (request, reply) => {
		await dismissRestoreNotice(db, requireUser(request).id);
		return reply.code(204).send();
	});
}
