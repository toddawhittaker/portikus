import {
	BREACHED_PASSWORD_MESSAGE,
	DEX_ACCOUNT_ISSUER,
	type DexApi,
	dexLocalSubject,
	hashDexPassword,
	isBreachedPassword,
	LOCAL_ADMIN_USER_ID,
} from "@portikus/auth";
import { PasswordResetComplete, PasswordResetRequest } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type Kysely, sql } from "kysely";
import { resetConfirmationMessage, resetMessage } from "../account-email/messages.js";
import {
	accountEmailDeps,
	accountEmailEnabled,
	sendAccountEmail,
} from "../account-email/send.js";
import {
	type AccountEmailPurpose,
	consumeAccountEmailToken,
	type IssuedAccountEmailToken,
	issueAccountEmailToken,
	markAccountEmailTokenSent,
	releaseAccountEmailToken,
	revokeAccountEmailToken,
	SEND_WINDOW_MS,
	supersedeAccountEmailTokens,
	unendedAccountEmailToken,
} from "../account-email/tokens.js";
import { DexCallFailed, viaDex } from "../admin/dex-accounts.js";
import { revokeKeys } from "../api-keys/actions.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError } from "../http.js";
import { addressKey } from "../rate-limit.js";
import { credentialsChanged } from "../sessions/end-sessions.js";
import { requestMetadata } from "../sessions/start-session.js";
import { accountKey } from "../signin-throttle.js";
import { createStoredCounter } from "../stored-counter.js";

const HOUR_MS = 60 * 60_000;
const TEN_MINUTES_MS = 10 * 60_000;
/** How often a request waiting on another's send looks again. */
const SENDING_POLL_MS = 100;

/** The audit action of a completed emailed reset; passwordStamp ends known-device cookies on it. */
const RESET_DONE_ACTION = "user.password_reset_by_email";
const REQUESTED_ACTION = "user.password_reset_requested";

/** Thrown inside the transaction to roll it back; the caller answers as for a bad link. */
class NoPassword extends Error {}

/** Put an account behind the password gate (SPEC.md section 5.3), or lift it. */
async function setPasswordGate(
	trx: Kysely<Database>,
	userId: string,
	on: boolean,
): Promise<void> {
	await trx
		.updateTable("users")
		.set({ must_change_password: on, updated_at: new Date().toISOString() })
		.where("id", "=", userId)
		.execute();
}

/** A login the reset form can match: ASCII only, so look-alike letters never match. */
function loginKey(login: string): string | null {
	const key = accountKey(login);
	return key.length > 0 && /^[\x21-\x7e]+$/.test(key) ? key : null;
}

/**
 * Forgotten password by email (SPEC.md sections 5.3 and 24.13). Neither
 * route needs a session; the auth plugin checks CSRF on both. Tokens are
 * never logged or audited: audit rows carry only the token row id.
 */
export function registerPasswordResetRoutes(
	app: FastifyInstance,
	deps: ServerDeps,
): void {
	const { db, config, logger } = deps;
	const counter = (scope: string, limit: number, windowMs: number) =>
		createStoredCounter({ db, logger, scope, limit, windowMs });
	const perAddress = counter("reset-request", 5, HOUR_MS);
	const perAccount = counter("reset-account", 3, HOUR_MS);
	const siteWide = counter("reset-site", 100, HOUR_MS);
	const badTokens = counter("reset-token", 20, TEN_MINUTES_MS);

	const mail = accountEmailDeps(deps);

	// Detached work still running; shutdown waits for it so no query outlives the pool.
	const pending = new Set<Promise<void>>();
	function detach(work: () => Promise<void>): void {
		const task = work()
			.catch((err: unknown) => {
				logger.error({ err }, "password reset email task failed");
			})
			.finally(() => pending.delete(task));
		pending.add(task);
	}
	app.addHook("onClose", async () => {
		await Promise.all([...pending]);
	});

	async function auditThrottled(request: FastifyRequest, scope: string): Promise<void> {
		await recordAudit(db, {
			actor: "unknown",
			target: "unknown",
			action: "auth.throttled",
			result: "denied",
			metadata: { ip: request.ip, scope },
		});
	}

	/**
	 * The Portikus account for a login, locked, with the address Dex holds
	 * for it read under the lock, or null when there is none to mail. The
	 * accounts Portikus records under the address are locked first, so one
	 * Dex listing is enough, and it is read after any email change holding the
	 * same lock has finished: a link is never issued for an address the
	 * account has left (SPEC.md section 5.3). Portikus's record only picks
	 * which accounts to lock; Dex decides whether the address is theirs.
	 */
	async function lockAccount(trx: Kysely<Database>, dex: DexApi, key: string) {
		const candidates = await trx
			.selectFrom("users")
			.select(["id", "oidc_subject"])
			.where(sql<string>`lower(email)`, "=", key)
			.where("oidc_issuer", "=", DEX_ACCOUNT_ISSUER)
			.where("disabled_at", "is", null)
			.orderBy("id")
			.forUpdate()
			.execute();
		if (candidates.length === 0) return null;
		const listed = await viaDex(dex.listPasswords());
		for (const password of listed) {
			if (password.email.toLowerCase() !== key) continue;
			const user = candidates.find(
				(c) => c.oidc_subject === dexLocalSubject(password.userId),
			);
			if (user) {
				return { id: user.id, dexUserId: password.userId, email: password.email };
			}
		}
		return null;
	}

	type Issue =
		| { kind: "none" }
		| { kind: "audit"; target: string; result: "ok" | "denied"; metadata: object }
		/** Another request's link is still being sent; look again once that send ends. */
		| { kind: "sending"; target: string }
		| { kind: "send"; target: string; email: string; issued: IssuedAccountEmailToken };

	/** Decide under the account's lock whether to send a new link, and issue it. */
	async function issueReset(dex: DexApi, key: string): Promise<Issue> {
		return db.transaction().execute(async (trx): Promise<Issue> => {
			const found = await lockAccount(trx, dex, key);
			if (!found) return { kind: "none" };
			if (found.dexUserId === LOCAL_ADMIN_USER_ID) {
				// The install administrator recovers with portikus reset-admin (SPEC.md 24.13).
				return {
					kind: "audit",
					target: found.id,
					result: "denied",
					metadata: { reason: "install_administrator" },
				};
			}
			// A live link already went to this address: no new mail, and nothing counted.
			const existing = await unendedAccountEmailToken(trx, found.id, "reset");
			if (existing?.sent) {
				return {
					kind: "audit",
					target: found.id,
					result: "ok",
					metadata: { tokenId: existing.id, reused: true },
				};
			}
			// A link whose mail may yet fail is no reason to send nothing: wait to see.
			if (existing) return { kind: "sending", target: found.id };
			const account = await perAccount.attempt(key);
			if (!account.allowed) return { kind: "none" };
			// Counted only for a real account, so made-up logins cannot use up the site's mail.
			const site = await siteWide.attempt("site");
			if (!site.allowed) {
				if (site.audit) logger.warn("site-wide password reset limit reached");
				return { kind: "none" };
			}
			const issued = await issueAccountEmailToken(trx, {
				userId: found.id,
				purpose: "reset",
				createdBy: null,
				unsent: true,
			});
			return { kind: "send", target: found.id, email: found.email, issued };
		});
	}

	async function sendReset(
		dex: DexApi,
		login: string,
		metadata: Record<string, unknown>,
	): Promise<void> {
		// Off means no link is made at all, not one that is made and never sent.
		if (!(await accountEmailEnabled(db))) return;
		const key = loginKey(login);
		if (key === null) return;
		let decided = await issueReset(dex, key);
		// Only a sent link is reused, so wait for another request's send to end, then decide again.
		const giveUp = Date.now() + SEND_WINDOW_MS;
		while (decided.kind === "sending" && Date.now() < giveUp) {
			while (
				Date.now() < giveUp &&
				(await unendedAccountEmailToken(db, decided.target, "reset"))?.sent === false
			) {
				await new Promise((resolve) => setTimeout(resolve, SENDING_POLL_MS));
			}
			decided = await issueReset(dex, key);
		}
		// Still sending after the whole window cannot be: that link has run out.
		if (decided.kind === "none" || decided.kind === "sending") return;
		if (decided.kind === "audit") {
			await recordAudit(db, {
				actor: "unknown",
				target: decided.target,
				action: REQUESTED_ACTION,
				result: decided.result,
				metadata: { ...decided.metadata, ...metadata },
			});
			return;
		}
		const { issued } = decided;
		// Only to the address Dex stores for this account, never one the request typed.
		const sent = await sendAccountEmail(
			mail,
			decided.email,
			resetMessage(config.PUBLIC_URL, issued.token),
		);
		try {
			await recordAudit(db, {
				actor: "unknown",
				target: decided.target,
				action: REQUESTED_ACTION,
				result: sent.ok ? "ok" : "failed",
				metadata: {
					tokenId: issued.id,
					...(sent.ok ? {} : { reason: sent.reason }),
					...metadata,
				},
			});
		} catch (error) {
			// No row, no working link (SPEC.md section 24.11): the mail may be out,
			// so the link it carries is ended.
			await revokeAccountEmailToken(db, issued.id);
			throw error;
		}
		if (sent.ok) {
			await markAccountEmailTokenSent(db, issued);
			await supersedeAccountEmailTokens(db, {
				userId: decided.target,
				purpose: "reset",
				keepId: issued.id,
			});
		} else {
			// A link nobody received is not left valid; other links stay as they were.
			await revokeAccountEmailToken(db, issued.id);
		}
	}

	app.post("/auth/password-reset", async (request, reply) => {
		const dex = deps.dex;
		if (!dex) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const body = parseOr400(
			PasswordResetRequest,
			request.body ?? {},
			reply,
			"Enter your email address.",
		);
		if (!body) return reply;
		const decision = await perAddress.attempt(addressKey(request.ip));
		if (!decision.allowed) {
			if (decision.audit) await auditThrottled(request, "password-reset-request");
			return sendError(
				reply,
				429,
				"RATE_LIMITED",
				"Too many reset requests from your network. Try again in an hour.",
			);
		}
		const metadata = requestMetadata(request);
		// Answer first, so the time taken says nothing about whether the account exists.
		detach(() => sendReset(dex, body.login, metadata));
		return reply.status(202).send({});
	});

	function badLink(reply: FastifyReply) {
		return sendError(
			reply,
			400,
			"RESET_LINK_INVALID",
			"This link has expired or was already used. Ask for a new one.",
		);
	}

	/**
	 * Set the new password for the account behind a link, ending every
	 * session. Everything else is committed even when Dex then fails: the
	 * account is left behind the password gate with no session or other
	 * link, and this link works again so the holder can retry (SPEC.md
	 * section 5.3). The account's lock is held throughout, as an email
	 * change holds it.
	 */
	async function complete(
		request: FastifyRequest,
		dex: DexApi,
		token: string,
		hash: string,
	): Promise<{ userId: string; email: string } | null> {
		let dexFailure: DexCallFailed | null = null;
		let done: { userId: string; email: string } | null;
		try {
			done = await db.transaction().execute(async (trx) => {
				let purpose: AccountEmailPurpose = "reset";
				let used = await consumeAccountEmailToken(trx, token, "reset");
				if (!used) {
					// An invitation's link opens the same page and sets the first password.
					purpose = "invite";
					used = await consumeAccountEmailToken(trx, token, "invite");
				}
				if (!used) return null;
				const user = await trx
					.selectFrom("users")
					.select(["oidc_subject"])
					.where("id", "=", used.userId)
					.where("oidc_issuer", "=", DEX_ACCOUNT_ISSUER)
					.where("disabled_at", "is", null)
					.forUpdate()
					.executeTakeFirst();
				if (!user || user.oidc_subject === dexLocalSubject(LOCAL_ADMIN_USER_ID)) {
					throw new NoPassword();
				}
				const password = (await viaDex(dex.listPasswords())).find(
					(p) => dexLocalSubject(p.userId) === user.oidc_subject,
				);
				if (!password) throw new NoPassword();
				await credentialsChanged(trx, used.userId);
				await setPasswordGate(trx, used.userId, true);
				// Whoever held the old password may have made the keys (SPEC.md section 24.13).
				await revokeKeys(trx, { userId: used.userId }, used.userId, {
					reason: "password_reset",
					...requestMetadata(request),
				});
				let updated: "updated" | "not_found";
				try {
					updated = await viaDex(dex.updatePassword(password.email, hash));
				} catch (err) {
					if (!(err instanceof DexCallFailed)) throw err;
					dexFailure = err;
					await releaseAccountEmailToken(trx, used.id);
					return null;
				}
				if (updated === "not_found") throw new NoPassword();
				await setPasswordGate(trx, used.userId, false);
				await recordAudit(trx, {
					actor: `user:${used.userId}`,
					target: used.userId,
					action: RESET_DONE_ACTION,
					result: "ok",
					metadata: { tokenId: used.id, purpose, ...requestMetadata(request) },
				});
				return { userId: used.userId, email: password.email };
			});
		} catch (err) {
			if (err instanceof NoPassword) return null;
			throw err;
		}
		if (dexFailure) throw dexFailure;
		return done;
	}

	app.post("/auth/password-reset/complete", async (request, reply) => {
		const dex = deps.dex;
		if (!dex) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const body = PasswordResetComplete.safeParse(request.body ?? {});
		if (!body.success) {
			// Zod's messages name the rule, never the value.
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				body.error.issues[0]?.message ?? "Invalid request",
			);
		}
		// SPEC.md section 24.13; checked before the link is used up.
		if (isBreachedPassword(body.data.password)) {
			return sendError(reply, 400, "VALIDATION_FAILED", BREACHED_PASSWORD_MESSAGE);
		}
		const decision = await badTokens.attempt(addressKey(request.ip));
		if (!decision.receipt) {
			if (decision.audit) await auditThrottled(request, "password-reset-complete");
			return sendError(
				reply,
				429,
				"RATE_LIMITED",
				"Too many tries with reset links. Please wait a few minutes and try again.",
			);
		}
		const hash = await hashDexPassword(body.data.password);
		let done: Awaited<ReturnType<typeof complete>>;
		try {
			done = await complete(request, dex, body.data.token, hash);
		} catch (err) {
			await badTokens.giveBack(decision.receipt);
			if (!(err instanceof DexCallFailed)) throw err;
			// The gRPC status only: the request carried a password.
			request.log.error({ grpcCode: err.grpcCode }, "dex call failed");
			return sendError(
				reply,
				503,
				"DEX_UNAVAILABLE",
				"Dex could not be reached. Try again.",
			);
		}
		if (!done) return badLink(reply);
		await badTokens.giveBack(decision.receipt);
		const { email } = done;
		detach(async () => {
			await sendAccountEmail(mail, email, resetConfirmationMessage(config.PUBLIC_URL));
		});
		// No session starts: the person signs in again, second factor and all.
		return reply.status(204).send();
	});
}
