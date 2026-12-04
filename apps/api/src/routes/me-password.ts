import {
	BREACHED_PASSWORD_MESSAGE,
	type DexApi,
	hashDexPassword,
	hashSessionToken,
	isBreachedPassword,
	localDexUserId,
	requireUser,
} from "@portikus/auth";
import { ChangePasswordRequest } from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { revokeAccountEmailTokens } from "../account-email/tokens.js";
import { toAuthOptions } from "../auth-options.js";
import type { ServerDeps } from "../deps.js";
import { sendError } from "../http.js";
import { rotateSession } from "../sessions/rotate.js";
import { requestMetadata } from "../sessions/start-session.js";
import { createAccountThrottle } from "../signin-throttle.js";

/** Thrown inside the transaction when Dex no longer holds the password. */
class PasswordGone extends Error {}

/** Why a new password is refused beyond the length rule, or null when it is fine. */
function newPasswordProblem(
	currentPassword: string,
	newPassword: string,
): string | null {
	if (newPassword === currentPassword) {
		return "Choose a password different from the current one.";
	}
	// SPEC.md section 24.13.
	if (isBreachedPassword(newPassword)) return BREACHED_PASSWORD_MESSAGE;
	return null;
}

/**
 * Settings, Password: change a Dex local password (SPEC.md section
 * 5.3). The only route an account with the flag may use besides
 * `/auth/*` (SPEC.md section 5.3). No password or hash is ever logged or audited.
 */
export function registerMePasswordRoutes(app: FastifyInstance, deps: ServerDeps): void {
	const { db } = deps;
	const auth = toAuthOptions(deps.config);
	const throttle = createAccountThrottle({ db, logger: deps.logger });

	function notLocal(reply: FastifyReply) {
		sendError(reply, 400, "NOT_LOCAL_PASSWORD", "This account has no Dex password.");
		return reply;
	}

	function dexUnavailable(request: FastifyRequest, reply: FastifyReply, err: unknown) {
		const code = (err as { code?: unknown }).code;
		if (typeof code !== "number") throw err;
		// The gRPC status only: the request carried a password.
		request.log.error({ grpcCode: code }, "dex call failed");
		sendError(reply, 503, "DEX_UNAVAILABLE", "Dex could not be reached. Try again.");
		return reply;
	}

	/** The refusal past the wrong-password limit, audited when the throttle asks. */
	async function throttled(
		request: FastifyRequest,
		reply: FastifyReply,
		userId: string,
		audit: boolean,
	) {
		if (audit) {
			await recordAudit(db, {
				actor: `user:${userId}`,
				target: userId,
				action: "auth.throttled",
				result: "denied",
				metadata: {
					ip: request.ip,
					scope: "password-change",
				},
			});
		}
		return sendError(
			reply,
			429,
			"RATE_LIMITED",
			"Too many wrong passwords. Please wait a few minutes and try again.",
		);
	}

	/**
	 * Store the new password and sign out every other session, in one
	 * transaction. Throws PasswordGone when Dex no longer holds the password.
	 */
	async function commitPasswordChange(
		dex: DexApi,
		request: FastifyRequest,
		userId: string,
		currentSession: string,
		email: string,
		hash: string,
	): Promise<void> {
		await db.transaction().execute(async (trx) => {
			const now = new Date().toISOString();
			await trx
				.updateTable("users")
				.set({ must_change_password: false, updated_at: now })
				.where("id", "=", userId)
				.execute();
			await trx
				.deleteFrom("sessions")
				.where("user_id", "=", userId)
				.where("id", "<>", currentSession)
				.execute();
			await trx
				.updateTable("preview_sessions")
				.set({ revoked_at: now })
				.where("user_id", "=", userId)
				.where("session_id", "<>", currentSession)
				.where("revoked_at", "is", null)
				.execute();
			await revokeAccountEmailTokens(trx, userId);
			await recordAudit(trx, {
				actor: `user:${userId}`,
				target: userId,
				action: "user.password_changed",
				result: "ok",
				metadata: {
					...requestMetadata(request),
				},
			});
			// Last, so a failure rolls the rest back.
			const updated = await dex.updatePassword(email, hash);
			if (updated === "not_found") throw new PasswordGone();
		});
	}

	app.post("/me/password", async (request, reply) => {
		const user = requireUser(request);
		const dex = deps.dex;
		if (!dex) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const body = ChangePasswordRequest.safeParse(request.body ?? {});
		if (!body.success) {
			// Zod's messages name the rule, never the value.
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				body.error.issues[0]?.message ?? "Invalid request",
			);
		}
		const { currentPassword, newPassword } = body.data;
		const problem = newPasswordProblem(currentPassword, newPassword);
		if (problem) return sendError(reply, 400, "VALIDATION_FAILED", problem);

		const row = await db
			.selectFrom("users")
			.select(["oidc_issuer", "oidc_subject"])
			.where("id", "=", user.id)
			.executeTakeFirstOrThrow();
		const dexUserId = localDexUserId(row);
		if (dexUserId === null) return notLocal(reply);

		const decision = await throttle.attempt(user.id);
		if (!decision.receipt) return throttled(request, reply, user.id, decision.audit);

		const actor = `user:${user.id}`;
		const currentSession = hashSessionToken(request.sessionToken as string);
		let wrong = false;
		try {
			// Found by user ID, so a changed email cannot point at someone else's password.
			const password = (await dex.listPasswords()).find((p) => p.userId === dexUserId);
			if (!password) return notLocal(reply);
			const verified = await dex.verifyPassword(password.email, currentPassword);
			if (verified === "not_found") return notLocal(reply);
			if (verified === "wrong") {
				wrong = true;
				await recordAudit(db, {
					actor: actor,
					target: user.id,
					action: "user.password_changed",
					result: "failed",
					metadata: {
						...requestMetadata(request),
					},
				});
				return sendError(
					reply,
					403,
					"WRONG_PASSWORD",
					"The current password is not right.",
				);
			}
			const hash = await hashDexPassword(newPassword);
			await commitPasswordChange(
				dex,
				request,
				user.id,
				currentSession,
				password.email,
				hash,
			);
		} catch (err) {
			if (err instanceof PasswordGone) return notLocal(reply);
			return dexUnavailable(request, reply, err);
		} finally {
			if (!wrong) await throttle.giveBack(decision.receipt);
		}
		// Passing the forced change is a gate, so the session gets a new ID (SPEC.md section 5.3).
		if (user.mustChangePassword) await rotateSession(db, auth, request, reply);
		return reply.status(204).send();
	});
}
