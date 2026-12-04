import { createHash, randomBytes } from "node:crypto";
import type { Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";

/**
 * Single-use links for emailed password reset and invitations (SPEC.md
 * section 5.3). A token is 32 random bytes; only its SHA-256 is stored, so a
 * database read alone cannot use a link. Never log or audit a token.
 */

export type AccountEmailPurpose = "reset" | "invite";

/** A reset link lasts 30 minutes, an invitation 7 days. */
export const TOKEN_LIFETIME_MS: Record<AccountEmailPurpose, number> = {
	reset: 30 * 60_000,
	invite: 7 * 24 * 60 * 60_000,
};

/**
 * How long a link made for a send still under way stays valid, without a
 * column to say it was sent: until the send is recorded its expiry is this
 * far from creation, then markAccountEmailTokenSent moves it to the full
 * lifetime. A link that expires this early was never sent, so it can neither
 * be reused for a later request nor outlive a send that never finished.
 */
export const SEND_WINDOW_MS = 5 * 60_000;

/** The earliest expiry a sent link can have: creation plus the send window. */
const sendWindowEnd = sql<Date>`created_at + make_interval(secs => ${sql.lit(SEND_WINDOW_MS / 1000)})`;

/** 32 bytes in base64url without padding is always 43 characters. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function hashAccountEmailToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export interface IssuedAccountEmailToken {
	/** The row id, the only thing an audit row may hold. */
	id: string;
	/** Goes into the emailed link and nowhere else. */
	token: string;
	expiresAt: Date;
}

/**
 * Issue a new link. Older links stay live until the caller knows this one
 * reached the mailbox, then calls supersedeAccountEmailTokens; when the send
 * fails the caller calls revokeAccountEmailToken, so a link nobody received
 * is not left valid.
 *
 * With `unsent`, the link is stored as not yet sent: it expires in
 * SEND_WINDOW_MS and liveAccountEmailToken does not count it, until the
 * caller records the send with markAccountEmailTokenSent. Without it the
 * link counts as sent from the start. `expiresAt` is always the full lifetime.
 */
export async function issueAccountEmailToken(
	db: Kysely<Database>,
	input: {
		userId: string;
		purpose: AccountEmailPurpose;
		/** The administrator who sent it; null when the account holder asked. */
		createdBy: string | null;
		/** Not yet sent; see above. */
		unsent?: boolean;
		now?: Date;
	},
): Promise<IssuedAccountEmailToken> {
	const now = input.now ?? new Date();
	const token = randomBytes(32).toString("base64url");
	const expiresAt = new Date(now.getTime() + TOKEN_LIFETIME_MS[input.purpose]);
	const row = await db
		.insertInto("account_email_tokens")
		.values({
			user_id: input.userId,
			purpose: input.purpose,
			token_hash: hashAccountEmailToken(token),
			created_by: input.createdBy,
			created_at: now,
			expires_at: input.unsent ? new Date(now.getTime() + SEND_WINDOW_MS) : expiresAt,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: row.id, token, expiresAt };
}

/** Record that an unsent link's mail went out, giving it its full lifetime. */
export async function markAccountEmailTokenSent(
	db: Kysely<Database>,
	issued: IssuedAccountEmailToken,
): Promise<void> {
	await db
		.updateTable("account_email_tokens")
		.set({ expires_at: issued.expiresAt })
		.where("id", "=", issued.id)
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.execute();
}

/** Revoke one link, still live, that was issued for a send that failed. */
export async function revokeAccountEmailToken(
	db: Kysely<Database>,
	id: string,
	now: Date = new Date(),
): Promise<void> {
	await db
		.updateTable("account_email_tokens")
		.set({ revoked_at: now })
		.where("id", "=", id)
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.execute();
}

/**
 * Revoke the older live links a newly sent one replaces: links of the same
 * purpose only, so a reset request never cancels a pending invitation
 * (SPEC.md section 5.3). Only links created before the kept one go, and of
 * links created in the same instant only the one with the lower id, so two
 * overlapping sends cannot revoke each other's links and leave none
 * working, and exactly one of any tied links stays.
 */
export async function supersedeAccountEmailTokens(
	db: Kysely<Database>,
	input: { userId: string; purpose: AccountEmailPurpose; keepId: string; now?: Date },
): Promise<void> {
	await db
		.updateTable("account_email_tokens")
		.set({ revoked_at: input.now ?? new Date() })
		.where("user_id", "=", input.userId)
		.where("purpose", "=", input.purpose)
		.where("id", "<>", input.keepId)
		.where((eb) => {
			const keptRow = () =>
				eb
					.selectFrom("account_email_tokens as kept")
					.where("kept.id", "=", input.keepId);
			// A tie on created_at (a Date is whole milliseconds) goes to the higher id.
			return eb.or([
				eb("created_at", "<", keptRow().select("kept.created_at")),
				eb.and([
					eb("created_at", "=", keptRow().select("kept.created_at")),
					eb("id", "<", keptRow().select("kept.id")),
				]),
			]);
		})
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.execute();
}

/**
 * Use a link once. Answers null for a token that is malformed, unknown, for
 * another purpose, expired, revoked or already used; the caller must not say which.
 */
export async function consumeAccountEmailToken(
	db: Kysely<Database>,
	token: string,
	purpose: AccountEmailPurpose,
	now: Date = new Date(),
): Promise<{ id: string; userId: string } | null> {
	if (!TOKEN_SHAPE.test(token)) return null;
	// One statement, so two requests racing on the same link cannot both win.
	const row = await db
		.updateTable("account_email_tokens")
		.set({ used_at: now })
		.where("token_hash", "=", hashAccountEmailToken(token))
		.where("purpose", "=", purpose)
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.where("expires_at", ">", now)
		.returning(["id", "user_id"])
		.executeTakeFirst();
	return row ? { id: row.id, userId: row.user_id } : null;
}

/** The account's links of this purpose that are neither used, revoked nor expired. */
function unendedLinks(
	db: Kysely<Database>,
	userId: string,
	purpose: AccountEmailPurpose,
	now: Date,
) {
	return db
		.selectFrom("account_email_tokens")
		.select("id")
		.where("user_id", "=", userId)
		.where("purpose", "=", purpose)
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.where("expires_at", ">", now);
}

/** The id of a live link of this purpose, whose mail was sent, for the account; or null. */
export async function liveAccountEmailToken(
	db: Kysely<Database>,
	userId: string,
	purpose: AccountEmailPurpose,
	now: Date = new Date(),
): Promise<string | null> {
	const row = await unendedLinks(db, userId, purpose, now)
		.where("expires_at", ">", sendWindowEnd)
		.orderBy("expires_at", "desc")
		.executeTakeFirst();
	return row?.id ?? null;
}

/** Whether a link of this purpose is still being sent: issued unsent, not yet revoked or run out. */
export async function sendingAccountEmailToken(
	db: Kysely<Database>,
	userId: string,
	purpose: AccountEmailPurpose,
	now: Date = new Date(),
): Promise<boolean> {
	const row = await unendedLinks(db, userId, purpose, now)
		.where("expires_at", "<=", sendWindowEnd)
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * Make a used link usable again, for a completion that could not finish,
 * so the holder can retry it. Must run in the transaction that used it.
 */
export async function releaseAccountEmailToken(
	trx: Kysely<Database>,
	id: string,
): Promise<void> {
	await trx
		.updateTable("account_email_tokens")
		.set({ used_at: null })
		.where("id", "=", id)
		.execute();
}

/** Revoke every live link of an account: on a password change, removal, disable or email change. */
export async function revokeAccountEmailTokens(
	db: Kysely<Database>,
	userId: string,
	now: Date = new Date(),
): Promise<void> {
	await db
		.updateTable("account_email_tokens")
		.set({ revoked_at: now })
		.where("user_id", "=", userId)
		.where("used_at", "is", null)
		.where("revoked_at", "is", null)
		.execute();
}

/** Delete links that can no longer be used. Returns how many rows went. */
export async function pruneEndedAccountEmailTokens(
	db: Kysely<Database>,
	now: Date,
): Promise<number> {
	const result = await db
		.deleteFrom("account_email_tokens")
		.where((eb) =>
			eb.or([
				eb("expires_at", "<=", now),
				eb("used_at", "is not", null),
				eb("revoked_at", "is not", null),
			]),
		)
		.executeTakeFirst();
	return Number(result.numDeletedRows);
}
