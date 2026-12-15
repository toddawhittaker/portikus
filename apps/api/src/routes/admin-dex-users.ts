import {
	type DexApi,
	DexPasswordGone,
	generateDexPassword,
	hashDexPassword,
	isStaff,
	requireRole,
	requireUser,
	resetSecondFactor,
} from "@portikus/auth";
import {
	CreateDexUserRequest,
	type CreateDexUserResponse,
	type DexPasswordResponse,
	UpdateDexUserRequest,
} from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
	createAdminSender,
	sendAdminSendFailure,
} from "../account-email/admin-send.js";
import { accountEmailEnabled } from "../account-email/send.js";
import { createDexAccount, DexCallFailed, viaDex } from "../admin/dex-accounts.js";
import { editDexUser, findDexPasswords } from "../admin/dex-user-edit.js";
import { refuseInstallAdminChange } from "../admin/install-admin.js";
import { notifyCredentialReset } from "../admin/reset-notice.js";
import { disableUser, loadAdminUser, sendDisableRefusal } from "../admin/users.js";
import { revokeKeys } from "../api-keys/actions.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, UuidParam } from "../http.js";
import { credentialsChanged } from "../sessions/end-sessions.js";
import { requestMetadata } from "../sessions/start-session.js";
import { requireStepUp } from "../sessions/step-up.js";

/**
 * Add, reset the password of, and remove standalone Dex users
 * (ADR 0028). The routes answer 404 unless the site runs Dex's
 * gRPC API. A generated password leaves Portikus only in one response body:
 * it is never stored, logged, or audited.
 */
export function registerAdminDexUserRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db } = deps;
	const sender = createAdminSender(deps);

	/** The Dex client, or null after answering 404 when the site has none. */
	function dexOr404(reply: FastifyReply): DexApi | null {
		if (deps.dex) return deps.dex;
		sendError(reply, 404, "NOT_FOUND", "Not found.");
		return null;
	}

	/** Answer 503 for a failed Dex call; anything else is not ours to hide. */
	function dexUnavailable(request: FastifyRequest, reply: FastifyReply, err: unknown) {
		if (!(err instanceof DexCallFailed)) throw err;
		// The gRPC status only: a request carries a hash, never logged.
		request.log.error({ grpcCode: err.grpcCode }, "dex call failed");
		sendError(reply, 503, "DEX_UNAVAILABLE", "Dex could not be reached. Try again.");
	}

	/**
	 * The Dex password behind a Portikus account: `email` is the one that
	 * matches the account, and `emails` lists every one under its user ID.
	 */
	async function findDexPassword(dex: DexApi, id: string) {
		const found = await findDexPasswords(db, dex, id);
		if (found.found === "no_account") return { found: "no_account" } as const;
		if (found.found === "not_local" || !found.current) {
			return { found: "not_local" } as const;
		}
		return {
			found: "yes",
			email: found.current.email,
			emails: found.mine.map((p) => p.email),
		} as const;
	}

	/**
	 * The account a credential reset is for, or null after answering: not
	 * the caller's own, and not the install administrator (SPEC.md 24.13).
	 */
	async function resetTarget(
		request: FastifyRequest,
		reply: FastifyReply,
		refusal: { self: string; action: string },
	) {
		const actor = requireUser(request);
		const dex = dexOr404(reply);
		if (!dex) return null;
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return null;
		const id = params.id;
		if (id === actor.id) {
			sendError(reply, 400, "VALIDATION_FAILED", refusal.self);
			return null;
		}
		const refused = await refuseInstallAdminChange(db, {
			request,
			reply,
			actorId: actor.id,
			targetId: id,
			action: refusal.action,
		});
		if (refused) return null;
		return { actor, dex, id };
	}

	const notLocal = (reply: FastifyReply) =>
		sendError(reply, 400, "VALIDATION_FAILED", "This account has no Dex password.");

	const adminOnly = { preHandler: requireRole("administrator") };

	// A new Dex password and its pre-created account.
	app.post("/admin/dex-users", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const dex = dexOr404(reply);
		if (!dex) return reply;
		const body = parseOr400(CreateDexUserRequest, request.body ?? {}, reply);
		if (!body) return reply;
		const { sendLink, ...fields } = body;
		// A new staff account is a listed sensitive action (SPEC.md section 5.3).
		if (
			isStaff(fields.role) &&
			!(await requireStepUp(db, request, reply, { kind: "window" }))
		) {
			return reply;
		}
		if (sendLink && !(await accountEmailEnabled(db)))
			return sendAdminSendFailure(reply, "disabled");
		let created: Awaited<ReturnType<typeof createDexAccount>>;
		try {
			created = await createDexAccount(
				{ db, dex, log: request.log },
				{ ...fields, actorId: actor.id, metadata: requestMetadata(request) },
			);
		} catch (err) {
			return dexUnavailable(request, reply, err);
		}
		if (created === "exists") {
			return sendError(
				reply,
				409,
				"DEX_USER_EXISTS",
				"A Dex user with this email already exists.",
			);
		}
		const { id, password } = created;
		// A failed send still shows the password, so the person is not left without one.
		const emailed =
			sendLink === true &&
			(await sender.setPasswordLink({
				userId: id,
				actorId: actor.id,
				purpose: "invite",
				to: fields.email,
			})) === "sent";
		const user = await loadAdminUser(deps, id);
		if (!user) throw new Error("the new account vanished");
		const out: CreateDexUserResponse = {
			user,
			password: emailed ? null : password,
			emailed,
		};
		return out;
	});

	// A new password; the user's sessions end.
	app.post("/admin/dex-users/:id/reset-password", adminOnly, async (request, reply) => {
		// Resetting it would end the caller's own session before they saw the password.
		const target = await resetTarget(request, reply, {
			self: "You cannot reset your own password here.",
			action: "dex_user.password_reset",
		});
		if (!target) return reply;
		const { actor, dex, id } = target;
		const password = generateDexPassword();
		try {
			const found = await findDexPassword(dex, id);
			if (found.found === "no_account") {
				return sendError(reply, 404, "NOT_FOUND", "User not found");
			}
			if (found.found === "not_local") return notLocal(reply);
			const hash = await hashDexPassword(password);
			await db.transaction().execute(async (trx) => {
				await credentialsChanged(trx, id);
				await trx
					.updateTable("users")
					.set({ must_change_password: true })
					.where("id", "=", id)
					.execute();
				await recordAudit(trx, {
					actor: `user:${actor.id}`,
					target: id,
					action: "dex_user.password_reset",
					result: "ok",
					metadata: {
						...requestMetadata(request),
					},
				});
				await notifyCredentialReset(trx, id, "password");
				// A reset credential may have leaked, and the keys with it (SPEC.md section 24.13).
				await revokeKeys(trx, { userId: id }, actor.id, {
					reason: "password_reset",
					...requestMetadata(request),
				});
				// Last, so a password Dex no longer holds rolls the reset back.
				const updated = await viaDex(dex.updatePassword(found.email, hash));
				if (updated === "not_found") throw new DexPasswordGone();
			});
		} catch (err) {
			if (err instanceof DexPasswordGone) return notLocal(reply);
			return dexUnavailable(request, reply, err);
		}
		const out: DexPasswordResponse = { password };
		return out;
	});

	// Clear every second factor; the person enrols again at next sign-in.
	app.post(
		"/admin/dex-users/:id/reset-second-factor",
		adminOnly,
		async (request, reply) => {
			const target = await resetTarget(request, reply, {
				self: "You cannot reset your own two-factor sign-in here.",
				action: "auth.second_factor_reset",
			});
			if (!target) return reply;
			const { actor, dex, id } = target;
			try {
				const found = await findDexPassword(dex, id);
				if (found.found === "no_account") {
					return sendError(reply, 404, "NOT_FOUND", "User not found");
				}
				if (found.found === "not_local") return notLocal(reply);
			} catch (err) {
				return dexUnavailable(request, reply, err);
			}
			await db.transaction().execute(async (trx) => {
				await resetSecondFactor(trx, id, `user:${actor.id}`);
				await credentialsChanged(trx, id);
				await notifyCredentialReset(trx, id, "second_factor");
				await revokeKeys(trx, { userId: id }, actor.id, {
					reason: "second_factor_reset",
					...requestMetadata(request),
				});
			});
			return loadAdminUser(deps, id);
		},
	);

	// Delete the Dex password and disable the account.
	app.post("/admin/dex-users/:id/remove", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const dex = dexOr404(reply);
		if (!dex) return reply;
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const id = params.id;
		const refused = await refuseInstallAdminChange(db, {
			request,
			reply,
			actorId: actor.id,
			targetId: id,
			action: "dex_user.removed",
		});
		if (refused) return reply;
		try {
			const found = await findDexPassword(dex, id);
			if (found.found === "no_account") {
				return sendError(reply, 404, "NOT_FOUND", "User not found");
			}
			if (found.found === "not_local") return notLocal(reply);
			// Access ends and commits before Dex is touched, so a failed commit
			// leaves the password, and a Dex failure leaves a disabled account that
			// cannot sign in. The workspace stays for an administrator to archive.
			const result = await disableUser(db, {
				actorId: actor.id,
				targetId: id,
				metadata: requestMetadata(request),
				alsoInTransaction: async (trx) => {
					await revokeKeys(trx, { userId: id }, actor.id, {
						reason: "user_disabled",
						...requestMetadata(request),
					});
				},
			});
			if (!result.ok) return sendDisableRefusal(reply, result.reason);
			for (const email of found.emails) await viaDex(dex.deletePassword(email));
			// Written once the password is gone, so a row never says removed while
			// Dex still holds it. Pressing Remove again writes it only after a Dex
			// failure; if this write itself fails after Dex succeeded, a retry finds
			// no password and the row is never written.
			await recordAudit(db, {
				actor: `user:${actor.id}`,
				target: id,
				action: "dex_user.removed",
				result: "ok",
				metadata: {
					...requestMetadata(request),
				},
			});
		} catch (err) {
			return dexUnavailable(request, reply, err);
		}
		return loadAdminUser(deps, id);
	});

	// Email a reset link to the address Dex holds (SPEC.md section 5.3).
	app.post(
		"/admin/dex-users/:id/send-reset-link",
		adminOnly,
		async (request, reply) => {
			const target = await resetTarget(request, reply, {
				self: "You cannot send yourself a reset link here.",
				action: "dex_user.reset_link_sent",
			});
			if (!target) return reply;
			const { actor, dex, id } = target;
			let found: Awaited<ReturnType<typeof findDexPassword>>;
			try {
				found = await findDexPassword(dex, id);
			} catch (err) {
				return dexUnavailable(request, reply, err);
			}
			if (found.found === "no_account") {
				return sendError(reply, 404, "NOT_FOUND", "User not found");
			}
			if (found.found === "not_local") return notLocal(reply);
			if (!(await accountEmailEnabled(db)))
				return sendAdminSendFailure(reply, "disabled");
			let result: Awaited<ReturnType<typeof sender.setPasswordLink>>;
			let deleted = false;
			try {
				result = await sender.setPasswordLink({
					userId: id,
					actorId: actor.id,
					purpose: "reset",
					// Read again under the account's lock: the address may have moved since.
					to: async (trx) => {
						const locked = await findDexPasswords(trx, dex, id);
						deleted = locked.found === "no_account";
						return locked.found === "yes" && locked.current
							? locked.current.email
							: null;
					},
				});
			} catch (err) {
				return dexUnavailable(request, reply, err);
			}
			if (result === "no_address") {
				// The account was deleted after the first look: not found, like that look.
				return deleted
					? sendError(reply, 404, "NOT_FOUND", "User not found")
					: notLocal(reply);
			}
			if (result !== "sent") return sendAdminSendFailure(reply, result);
			return reply.status(204).send();
		},
	);

	// A new email or username, keeping the account and workspace (SPEC.md section 5.1).
	app.patch("/admin/dex-users/:id", adminOnly, async (request, reply) => {
		const target = await resetTarget(request, reply, {
			self: "You cannot change your own email or username here.",
			action: "dex_user.updated",
		});
		if (!target) return reply;
		const { actor, dex, id } = target;
		const body = parseOr400(UpdateDexUserRequest, request.body ?? {}, reply);
		if (!body) return reply;
		let edited: Awaited<ReturnType<typeof editDexUser>>;
		try {
			edited = await editDexUser(
				{ db, dex, sender, publicUrl: deps.config.PUBLIC_URL },
				{ id, actorId: actor.id, body, metadata: requestMetadata(request) },
			);
		} catch (err) {
			return dexUnavailable(request, reply, err);
		}
		if (edited === "no_account")
			return sendError(reply, 404, "NOT_FOUND", "User not found");
		if (edited === "not_local") return notLocal(reply);
		if (edited === "disabled") {
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"This account is disabled. Enable it first.",
			);
		}
		if (edited === "exists") {
			return sendError(
				reply,
				409,
				"DEX_USER_EXISTS",
				"A Dex user with this email already exists.",
			);
		}
		const user = await loadAdminUser(deps, id);
		if (!user) throw new Error("the edited account vanished");
		const out: CreateDexUserResponse = { user, ...edited };
		return out;
	});
}
