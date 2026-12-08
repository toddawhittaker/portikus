import { Readable } from "node:stream";
import { requireRole, requireUser } from "@portikus/auth";
import {
	AUDIT_EXPORT_CONTENT_TYPE,
	AuditExportRequest,
	type EndSessionsResponse,
	type IncidentSettings,
	IncidentSwitchRequest,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { auditRows } from "../admin/audit-rows.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError } from "../http.js";
import { clearPreviewLookups } from "../preview/store.js";
import { sessionIdOf } from "../sessions/step-up.js";

/** Rows read per query while an export streams, so a year of rows never sits in memory. */
const EXPORT_BATCH = 1000;

/**
 * The incident actions (SPEC.md sections 5.1, 5.3, 20.1 and 24.11): the
 * audit export, the audit retention hold, end every session and staff only.
 * Each is browser only and asks for its own second-factor proof every time;
 * `ROUTE_POLICY` declares that and the server adds the check.
 */
export function registerAdminIncidentRoutes(
	app: FastifyInstance,
	{ db }: ServerDeps,
): void {
	const adminOnly = { preHandler: requireRole("administrator") };

	app.get("/admin/incident", adminOnly, async (_request, reply) => {
		const row = await db
			.selectFrom("settings")
			.select(["audit_retention_hold", "staff_only"])
			.where("id", "=", 1)
			.executeTakeFirst();
		const body: IncidentSettings = {
			auditRetentionHold: row?.audit_retention_hold ?? false,
			staffOnly: row?.staff_only ?? false,
		};
		return reply.header("cache-control", "no-store").send(body);
	});

	app.post("/admin/audit/export", adminOnly, async (request, reply) => {
		const filter = parseOr400(
			AuditExportRequest,
			request.body ?? {},
			reply,
			"invalid audit filter",
		);
		if (!filter) return reply;
		// Recorded before any row leaves, so the export itself is on the trail.
		await recordAudit(db, {
			actor: `user:${requireUser(request).id}`,
			target: "audit",
			action: "audit.exported",
			result: "ok",
			metadata: { filter },
		});
		const date = new Date().toISOString().slice(0, 10);
		return reply
			.header("cache-control", "no-store")
			.header(
				"content-disposition",
				`attachment; filename="portikus-audit-${date}.jsonl"`,
			)
			.header("x-content-type-options", "nosniff")
			.type(AUDIT_EXPORT_CONTENT_TYPE)
			.send(Readable.from(exportLines(db, filter)));
	});

	app.put("/admin/incident/audit-hold", adminOnly, async (request, reply) => {
		const body = parseOr400(IncidentSwitchRequest, request.body, reply);
		if (!body) return reply;
		const changed = await setSwitch(db, requireUser(request).id, {
			column: "audit_retention_hold",
			action: "settings.audit_hold_updated",
			on: body.on,
		});
		if (!changed) return notSet(reply);
		return reply.code(204).send();
	});

	app.put("/admin/incident/staff-only", adminOnly, async (request, reply) => {
		const body = parseOr400(IncidentSwitchRequest, request.body, reply);
		if (!body) return reply;
		const changed = await setSwitch(db, requireUser(request).id, {
			column: "staff_only",
			action: "settings.staff_only_updated",
			on: body.on,
		});
		if (!changed) return notSet(reply);
		return reply.code(204).send();
	});

	app.post("/admin/incident/end-sessions", adminOnly, async (request, reply) => {
		const admin = requireUser(request);
		const own = sessionIdOf(request);
		const body = await db.transaction().execute(async (trx) => {
			// Revoked first, so the count is right: deleting a session deletes its previews.
			const previews = await trx
				.updateTable("preview_sessions")
				.set({ revoked_at: new Date().toISOString() })
				.where("revoked_at", "is", null)
				.where("session_id", "<>", own)
				.execute();
			// Open sockets close at their next session re-check (SPEC.md section 5.3).
			const sessions = await trx
				.deleteFrom("sessions")
				.where("id", "<>", own)
				.execute();
			const ended: EndSessionsResponse = {
				sessions: Number(sessions[0]?.numDeletedRows ?? 0),
				previewSessions: Number(previews[0]?.numUpdatedRows ?? 0),
			};
			await recordAudit(trx, {
				actor: `user:${admin.id}`,
				target: "sessions",
				action: "sessions.ended_all",
				result: "ok",
				metadata: ended,
			});
			return ended;
		});
		// The gateway's cached lookups would let an ended preview run for two more seconds.
		clearPreviewLookups();
		return reply.send(body);
	});
}

function notSet(reply: Parameters<typeof sendError>[0]) {
	return sendError(reply, 404, "NOT_FOUND", "Platform settings are not set yet");
}

/**
 * Turn one incident switch on or off, audited with where it stood before; no
 * row when it already stood there. False when the settings row is missing.
 */
async function setSwitch(
	db: Kysely<Database>,
	adminId: string,
	change: {
		column: "audit_retention_hold" | "staff_only";
		action: string;
		on: boolean;
	},
): Promise<boolean> {
	return db.transaction().execute(async (trx) => {
		const row = await trx
			.selectFrom("settings")
			.select(change.column)
			.where("id", "=", 1)
			.forUpdate()
			.executeTakeFirst();
		if (!row) return false;
		const from = row[change.column];
		if (from === change.on) return true;
		await trx
			.updateTable("settings")
			.set({ [change.column]: change.on })
			.where("id", "=", 1)
			.execute();
		await recordAudit(trx, {
			actor: `user:${adminId}`,
			target: "settings",
			action: change.action,
			result: "ok",
			metadata: { from, to: change.on },
		});
		return true;
	});
}

/** Every matching row as one JSON line, newest first, read a batch at a time. */
async function* exportLines(
	db: Kysely<Database>,
	filter: AuditExportRequest,
): AsyncGenerator<string> {
	let before: number | undefined;
	for (;;) {
		const rows = await auditRows(db, filter, before, EXPORT_BATCH);
		if (rows.length === 0) return;
		yield rows.map((row) => `${JSON.stringify(row)}\n`).join("");
		if (rows.length < EXPORT_BATCH) return;
		before = rows.at(-1)?.id;
	}
}
