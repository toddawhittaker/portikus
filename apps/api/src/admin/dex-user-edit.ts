import {
	type DexApi,
	type DexPassword,
	generateDexPassword,
	hashDexPassword,
	localDexUserId,
} from "@portikus/auth";
import type { UpdateDexUserRequest } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { recordAudit } from "@portikus/db";
import type { Kysely } from "kysely";
import type { AdminSender } from "../account-email/admin-send.js";
import { emailChangedMessage } from "../account-email/messages.js";
import { accountEmailEnabled } from "../account-email/send.js";
import { revokeKeys } from "../api-keys/actions.js";
import { credentialsChanged } from "../sessions/end-sessions.js";
import { viaDex } from "./dex-accounts.js";
import { notifyCredentialReset } from "./reset-notice.js";

/**
 * The Dex passwords of a Portikus account, found by the user ID in its
 * subject so a changed email cannot point at someone else's password. An
 * interrupted email change can leave none or two for one user ID.
 */
export async function findDexPasswords(db: Kysely<Database>, dex: DexApi, id: string) {
	const account = await db
		.selectFrom("users")
		.select([
			"oidc_issuer",
			"oidc_subject",
			"email",
			"preferred_username",
			"disabled_at",
		])
		.where("id", "=", id)
		.executeTakeFirst();
	if (!account) return { found: "no_account" } as const;
	const userId = localDexUserId(account);
	if (userId === null) return { found: "not_local" } as const;
	const all = await viaDex(dex.listPasswords());
	const mine = all.filter((p) => p.userId === userId);
	// The one matching the account's email, when there is one.
	const current: DexPassword | undefined =
		mine.find((p) => p.email === account.email) ?? mine[0];
	return { found: "yes", account, userId, all, mine, current } as const;
}

/**
 * Delete every password of the user ID under another email, then make or
 * refresh the one under `email` with a fresh password, which is returned.
 * "exists" when another user ID took the email meanwhile, "gone" when the
 * password to refresh vanished meanwhile.
 */
async function moveDexPassword(
	dex: DexApi,
	input: { mine: DexPassword[]; userId: string; email: string; username: string },
): Promise<{ password: string } | "exists" | "gone"> {
	const { mine, userId, email, username } = input;
	const password = generateDexPassword();
	const hash = await hashDexPassword(password);
	for (const p of mine) {
		if (p.email !== email) await viaDex(dex.deletePassword(p.email));
	}
	const kept = mine.find((p) => p.email === email);
	if (!kept) {
		const made = await viaDex(dex.createPassword({ email, username, userId, hash }));
		return made === "already_exists" ? "exists" : { password };
	}
	// A retry after the create: give it the new password and username.
	const updated = await viaDex(dex.updatePassword(email, hash));
	if (updated === "not_found") return "gone";
	if (kept.username !== username) await viaDex(dex.updateUsername(email, username));
	return { password };
}

/** Record the new email and username on the Portikus account and audit which changed. */
async function saveDexUserEdit(
	db: Kysely<Database>,
	edit: {
		id: string;
		actorId: string;
		email: string;
		username: string;
		emailChanged: boolean;
		usernameChanged: boolean;
		metadata: Record<string, unknown>;
	},
): Promise<void> {
	const { id, email, username, emailChanged, usernameChanged } = edit;
	await db.transaction().execute(async (trx) => {
		await trx
			.updateTable("users")
			.set({
				email,
				preferred_username: username,
				...(emailChanged ? { must_change_password: true } : {}),
			})
			.where("id", "=", id)
			.execute();
		// The account holder hears of the new password even with account email off.
		if (emailChanged) await notifyCredentialReset(trx, id, "password");
		// Which fields changed, never the addresses or names (SPEC.md section 24.8).
		await recordAudit(trx, {
			actor: `user:${edit.actorId}`,
			target: id,
			action: "dex_user.updated",
			result: "ok",
			metadata: {
				fields: [
					...(emailChanged ? ["email"] : []),
					...(usernameChanged ? ["username"] : []),
				],
				...edit.metadata,
			},
		});
	});
}

/**
 * Send a set-password link to the new address and a notice to the old one,
 * returning how the link send went. `previous` is Portikus's record, not
 * Dex's: after a half-done change Dex may hold only the new one.
 */
async function sendEmailChangeMail(
	ctx: { sender: AdminSender; publicUrl: string },
	mail: { id: string; actorId: string; email: string; previous: string },
) {
	const sent = await ctx.sender.setPasswordLink({
		userId: mail.id,
		actorId: mail.actorId,
		purpose: "invite",
		to: mail.email,
	});
	if (mail.previous && mail.previous !== mail.email) {
		// Best effort: the change has happened whether or not the old address hears of it.
		await ctx.sender.notice(mail.previous, emailChangedMessage(ctx.publicUrl));
	}
	return sent;
}

/**
 * Give a Dex user a new email, username, or both, keeping the user ID and
 * so the Portikus account and workspace (SPEC.md section 5.1). A username
 * changes in place and keeps the password. Dex cannot change a password's
 * email, so the old password is deleted and a new one made under the same
 * user ID with a fresh password. A failure between the two leaves no
 * password, which fails closed, and a retry finishes the change. Throws
 * DexCallFailed when Dex cannot be reached.
 */
export async function editDexUser(
	ctx: { db: Kysely<Database>; dex: DexApi; sender: AdminSender; publicUrl: string },
	input: {
		id: string;
		actorId: string;
		body: UpdateDexUserRequest;
		metadata: Record<string, unknown>;
	},
): Promise<
	| "no_account"
	| "not_local"
	| "disabled"
	| "exists"
	| { password: string | null; emailed: boolean }
> {
	const { db, dex } = ctx;
	const { id, body } = input;
	const found = await findDexPasswords(db, dex, id);
	if (found.found !== "yes") return found.found;
	const { account, userId, all, mine, current } = found;
	// A removed account must not get a password back (SPEC.md section 5.1).
	if (account.disabled_at !== null) return "disabled";
	// No password and no new email: nothing to finish a change with.
	if (!current && !body.email) return "not_local";

	const oldEmail = current?.email ?? account.email ?? "";
	const email = body.email ?? oldEmail;
	const username =
		body.username ?? current?.username ?? account.preferred_username ?? "";
	const emailChanged =
		!current || email !== account.email || mine.some((p) => p.email !== email);
	const usernameChanged =
		username !== current?.username || username !== account.preferred_username;
	if (!emailChanged && !usernameChanged) return { password: null, emailed: false };
	if (emailChanged && all.some((p) => p.email === email && p.userId !== userId)) {
		return "exists";
	}

	let password: string | null = null;
	if (emailChanged) {
		const moved = await db.transaction().execute(async (trx) => {
			// The reset request takes this lock to read the address, so no
			// link is issued for the old one while it moves (SPEC.md section 5.3).
			await trx
				.selectFrom("users")
				.select("id")
				.where("id", "=", id)
				.forUpdate()
				.execute();
			// Moving the password makes a new one, a credential reset: no row, no
			// change in Dex (SPEC.md section 24.11).
			await recordAudit(trx, {
				actor: `user:${input.actorId}`,
				target: id,
				action: "dex_user.password_reset",
				result: "requested",
				metadata: { reason: "email_changed", ...input.metadata },
			});
			await credentialsChanged(trx, id);
			// The new address starts a new credential, so the old one's keys go too.
			await revokeKeys(trx, { userId: id }, input.actorId, {
				reason: "email_changed",
				...input.metadata,
			});
			// Access ends whether or not Dex then fails, so a failure leaves no session or link alive.
			try {
				return {
					outcome: await moveDexPassword(dex, { mine, userId, email, username }),
				};
			} catch (failure) {
				return { failure };
			}
		});
		if ("failure" in moved) throw moved.failure;
		if (moved.outcome === "exists") return "exists";
		// Removed or moved meanwhile: Dex holds no password to show (SPEC.md section 24.11).
		if (moved.outcome === "gone") return "not_local";
		password = moved.outcome.password;
	} else if (current && current.username !== username) {
		await viaDex(dex.updateUsername(current.email, username));
	}

	await saveDexUserEdit(db, {
		id,
		actorId: input.actorId,
		email,
		username,
		emailChanged,
		usernameChanged,
		metadata: input.metadata,
	});

	if (!emailChanged || !(await accountEmailEnabled(db))) {
		return { password, emailed: false };
	}
	const sent = await sendEmailChangeMail(ctx, {
		id,
		actorId: input.actorId,
		email,
		previous: account.email ?? "",
	});
	// A failed send still shows the password, so the person is not left without one.
	return sent === "sent"
		? { password: null, emailed: true }
		: { password, emailed: false };
}
