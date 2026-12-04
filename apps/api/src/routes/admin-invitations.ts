import { isStaff, requireRole, requireUser } from "@portikus/auth";
import {
	CreateInvitationRequest,
	type CreateInvitationResponse,
	type InvitationList,
} from "@portikus/contracts";
import { isUniqueViolation, recordAudit } from "@portikus/db";
import type { FastifyInstance } from "fastify";
import {
	createAdminSender,
	sendAdminSendFailure,
} from "../account-email/admin-send.js";
import { accountEmailEnabled } from "../account-email/send.js";
import {
	createInvitation,
	INVITATION_COLUMNS,
	toInvitation,
} from "../admin/invitations.js";
import { alertKeyStaffChange } from "../api-keys/staff-changes.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, UuidParam } from "../http.js";
import { requestMetadata } from "../sessions/start-session.js";
import { requireStepUp } from "../sessions/step-up.js";

/**
 * Invite, list and revoke invitations; a first sign-in from an upstream
 * provider creates an account only by claiming one (SPEC.md §24.13).
 */
export function registerAdminInvitationRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db } = deps;
	const sender = createAdminSender(deps);
	const adminOnly = { preHandler: requireRole("administrator") };

	app.get("/admin/invitations", adminOnly, async () => {
		const rows = await db
			.selectFrom("account_invitations")
			.select(INVITATION_COLUMNS)
			.where("claimed_at", "is", null)
			.where("revoked_at", "is", null)
			.orderBy("created_at", "desc")
			.execute();
		const out: InvitationList = { invitations: rows.map(toInvitation) };
		return out;
	});

	app.post("/admin/invitations", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const body = parseOr400(CreateInvitationRequest, request.body ?? {}, reply);
		if (!body) return;
		const { sendEmail, ...fields } = body;
		// A key below destructive scope may invite students only: a new staff
		// account is a way in that outlives the key (SPEC.md section 24.13).
		if (
			request.apiKey &&
			request.apiKey.scope !== "destructive" &&
			fields.role !== "student"
		) {
			return sendError(
				reply,
				403,
				"SCOPE_REQUIRED",
				"Inviting an instructor or administrator needs a key with destructive scope.",
			);
		}
		// Inviting staff is a listed sensitive action (SPEC.md section 5.3).
		if (
			isStaff(fields.role) &&
			!(await requireStepUp(db, request, reply, { kind: "window" }))
		) {
			return reply;
		}
		if (sendEmail && !(await accountEmailEnabled(db))) {
			return sendAdminSendFailure(reply, "disabled");
		}
		let created: Awaited<ReturnType<typeof createInvitation>>;
		try {
			created = await createInvitation(
				db,
				actor.id,
				fields,
				requestMetadata(request),
				async (trx) => {
					if (!isStaff(fields.role)) return;
					await alertKeyStaffChange(trx, request, {
						action: `invited ${fields.email} to join as`,
						target: `an ${fields.role}`,
					});
				},
			);
		} catch (err) {
			if (!isUniqueViolation(err)) throw err;
			return sendError(
				reply,
				409,
				"INVITATION_EXISTS",
				"This email already has an invitation waiting.",
			);
		}
		// The invitation stands even when its email fails; Resend tries again.
		const emailed =
			sendEmail === true &&
			(await sender.invitation({
				invitationId: created.id,
				actorId: actor.id,
				to: created.email,
			})) === "sent";
		const out: CreateInvitationResponse = { ...created, emailed };
		return reply.status(201).send(out);
	});

	// Email a waiting invitation again (SPEC.md section 5.3).
	app.post("/admin/invitations/:id/send", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const row = await db
			.selectFrom("account_invitations")
			.select(["id", "email", "role"])
			.where("id", "=", params.id)
			.where("claimed_at", "is", null)
			.where("revoked_at", "is", null)
			.executeTakeFirst();
		if (!row) {
			return sendError(reply, 404, "NOT_FOUND", "No waiting invitation with this ID.");
		}
		// Sending a staff invitation is inviting staff (SPEC.md section 5.3).
		if (
			isStaff(row.role) &&
			!(await requireStepUp(db, request, reply, { kind: "window" }))
		) {
			return reply;
		}
		if (!(await accountEmailEnabled(db)))
			return sendAdminSendFailure(reply, "disabled");
		const result = await sender.invitation({
			invitationId: row.id,
			actorId: actor.id,
			to: row.email,
		});
		if (result !== "sent") return sendAdminSendFailure(reply, result);
		return reply.status(204).send();
	});

	app.post("/admin/invitations/:id/revoke", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const row = await db.transaction().execute(async (trx) => {
			const revoked = await trx
				.updateTable("account_invitations")
				.set({ revoked_at: new Date().toISOString() })
				.where("id", "=", params.id)
				.where("claimed_at", "is", null)
				.where("revoked_at", "is", null)
				.returning(INVITATION_COLUMNS)
				.executeTakeFirst();
			if (!revoked) return null;
			await recordAudit(trx, {
				actor: `user:${actor.id}`,
				target: `invitation:${revoked.id}`,
				action: "admin.invitation_revoked",
				result: "ok",
				metadata: { ...requestMetadata(request) },
			});
			return revoked;
		});
		if (!row) {
			return sendError(reply, 404, "NOT_FOUND", "No waiting invitation with this ID.");
		}
		return toInvitation(row);
	});
}
