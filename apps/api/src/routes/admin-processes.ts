import { requireRole, requireUser } from "@portikus/auth";
import { type AdminProcessSnapshot, InstanceProcess } from "@portikus/contracts";
import { recordAudit, recordNotification } from "@portikus/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, sendWorkspaceNotFound, UuidParam } from "../http.js";
import { parseStop, stopFromHost } from "../workspaces/process-stop.js";

const adminOnly = { preHandler: requireRole("administrator") };
const Rows = z.array(InstanceProcess);

/** What the student is told; it names no process (SPEC.md §20.1). */
export const ADMIN_STOP_NOTIFICATION_TITLE =
	"An administrator stopped a process in your workspace";

/**
 * The administrator's process list and stop (ADRs 0037 and 0087; SPEC.md
 * §20.1, §24.11). Neither asks the workspace agent, and the API never calls
 * the controller: Refresh writes a request row and the browser polls; Stop
 * writes a request row and waits for the worker's answer, which the host's
 * /proc decided.
 */
export function registerAdminProcessRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db } = deps;

	async function loadWorkspace(id: string) {
		return db
			.selectFrom("workspaces")
			.select(["id", "owner_user_id", "state"])
			.where("id", "=", id)
			.executeTakeFirst();
	}

	app.post(
		"/admin/workspaces/:id/processes/refresh",
		adminOnly,
		async (request, reply) => {
			const admin = requireUser(request);
			const params = parseOr400(
				UuidParam,
				request.params,
				reply,
				"invalid workspace id",
			);
			if (!params) return;
			const row = await loadWorkspace(params.id);
			if (!row) return sendWorkspaceNotFound(reply);
			if (row.state !== "running") {
				return sendError(
					reply,
					409,
					"WORKSPACE_NOT_RUNNING",
					"The workspace is not running",
				);
			}
			// Millisecond precision, so the worker can match the request it served.
			const requestedAt = new Date().toISOString();
			await db.transaction().execute(async (trx) => {
				await trx
					.insertInto("workspace_process_snapshots")
					.values({ workspace_id: row.id, requested_at: requestedAt })
					.onConflict((oc) =>
						oc.column("workspace_id").doUpdateSet({ requested_at: requestedAt }),
					)
					.execute();
				// Reading what a student runs is audited (SPEC.md §24.11).
				await recordAudit(trx, {
					actor: `user:${admin.id}`,
					target: row.id,
					action: "workspace.processes_read",
					result: "ok",
				});
			});
			return reply.status(202).send({ requestedAt });
		},
	);

	app.get("/admin/workspaces/:id/processes", adminOnly, async (request, reply) => {
		const params = parseOr400(UuidParam, request.params, reply, "invalid workspace id");
		if (!params) return;
		const row = await loadWorkspace(params.id);
		if (!row) return sendWorkspaceNotFound(reply);
		const snap = await db
			.selectFrom("workspace_process_snapshots")
			.selectAll()
			.where("workspace_id", "=", row.id)
			.executeTakeFirst();
		const rows = Rows.safeParse(snap?.processes ?? []);
		const out: AdminProcessSnapshot = {
			requestedAt: snap ? snap.requested_at.toISOString() : null,
			takenAt: snap?.taken_at ? snap.taken_at.toISOString() : null,
			processes: rows.success ? rows.data : [],
			error: snap?.error ?? (rows.success ? null : "BAD_SNAPSHOT"),
		};
		return out;
	});

	app.post(
		"/admin/workspaces/:id/processes/:pid/stop",
		adminOnly,
		async (request, reply) => {
			const admin = requireUser(request);
			const params = UuidParam.safeParse({ id: (request.params as { id: string }).id });
			const parsed = parseStop((request.params as { pid: string }).pid, request.body);
			if (!params.success || !parsed) {
				return sendError(reply, 400, "VALIDATION_FAILED", "invalid process id or body");
			}
			const row = await loadWorkspace(params.data.id);
			if (!row) return sendWorkspaceNotFound(reply);
			if (row.state !== "running") {
				return sendError(
					reply,
					409,
					"WORKSPACE_NOT_RUNNING",
					"The workspace is not running",
				);
			}
			// The student hears only of a stop the host saw end the process
			// (SPEC.md §20.1); nothing the workspace says is asked.
			return stopFromHost({
				db,
				workspaceId: row.id,
				actorId: admin.id,
				pid: parsed.pid,
				body: parsed.body,
				reply,
				log: request.log,
				onExited: (trx) =>
					recordNotification(trx, row.owner_user_id, {
						tone: "neutral",
						title: ADMIN_STOP_NOTIFICATION_TITLE,
						body: "",
					}),
			});
		},
	);
}
