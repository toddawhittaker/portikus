import {
	createCipheriv,
	createDecipheriv,
	hkdfSync,
	randomBytes,
	randomInt,
} from "node:crypto";
import { type Database, recordAudit } from "@portikus/db";
import type { Kysely } from "kysely";
import { dexLocalUserId } from "./dex-subject.js";
import { sha256Hex } from "./hash.js";
import { isCourseIssuer } from "./links.js";
import { matchTotp } from "./totp.js";

/**
 * The second factor of Dex local-password accounts (SPEC.md section
 * 24.13): TOTP secrets sealed at rest, single-use recovery codes, and the
 * reset an administrator or `reset-admin` uses. Nothing here logs a
 * secret or a code.
 */

const SEALED_PREFIX = "v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;
export const RECOVERY_CODE_COUNT = 10;
/** How long a started enrolment may wait for its first code. */
const ENROL_TTL_MS = 10 * 60_000;

/**
 * The key that seals TOTP secrets and pending enrolments, from the
 * install's own second-factor key (64 hex characters) rather than the
 * session secret, so rotating sessions never strands a factor and a
 * restore that carries the key file can open them (SPEC.md section 24.13).
 */
export function secondFactorKey(hexKey: string): Buffer {
	return deriveSealKey(hexKey, "portikus second factor secrets v1");
}

/**
 * The key that seals the built-in AI provider's key (SPEC.md section 24.8).
 * It comes from the same install key as the second factor, under its own
 * label, so a backup that carries the one file opens both and neither
 * sealed value opens with the other's key.
 */
export function aiKeySealKey(hexKey: string): Buffer {
	return deriveSealKey(hexKey, "portikus ai key v1");
}

function deriveSealKey(hexKey: string, label: string): Buffer {
	if (!/^[0-9a-f]{64}$/i.test(hexKey))
		throw new Error("the second-factor key must be 64 hexadecimal characters");
	return Buffer.from(hkdfSync("sha256", Buffer.from(hexKey, "hex"), "", label, 32));
}

/**
 * AES-256-GCM with `context` as additional data, so a sealed value only
 * opens for the account and purpose it was made for.
 */
export function sealSecret(key: Buffer, plaintext: Buffer, context: string): string {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(context, "utf8"));
	const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return (
		SEALED_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")
	);
}

/** The plaintext of `sealSecret`, or null when the value, key or context is wrong. */
export function openSecret(
	key: Buffer,
	sealed: string,
	context: string,
): Buffer | null {
	if (!sealed.startsWith(SEALED_PREFIX)) return null;
	const raw = Buffer.from(sealed.slice(SEALED_PREFIX.length), "base64url");
	if (raw.length < IV_BYTES + TAG_BYTES) return null;
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
		decipher.setAAD(Buffer.from(context, "utf8"));
		decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
		return Buffer.concat([
			decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
			decipher.final(),
		]);
	} catch {
		return null;
	}
}

function storedContext(userId: string): string {
	return `totp:${userId}`;
}

function pendingContext(userId: string, expiresAt: number): string {
	return `totp-pending:${userId}:${expiresAt}`;
}

/**
 * A started enrolment: the new secret sealed for this account with its
 * expiry, so the server keeps nothing until the first code proves the
 * authenticator holds it.
 */
export function sealPendingTotp(
	key: Buffer,
	userId: string,
	secret: Buffer,
	nowMs: number,
): string {
	const expiresAt = nowMs + ENROL_TTL_MS;
	return `${expiresAt}.${sealSecret(key, secret, pendingContext(userId, expiresAt))}`;
}

/** The secret of a started enrolment, or null when it is expired, forged or another account's. */
export function openPendingTotp(
	key: Buffer,
	userId: string,
	token: string,
	nowMs: number,
): Buffer | null {
	const dot = token.indexOf(".");
	const expiresAt = Number(token.slice(0, dot));
	if (dot < 1 || !Number.isSafeInteger(expiresAt) || expiresAt <= nowMs) return null;
	return openSecret(key, token.slice(dot + 1), pendingContext(userId, expiresAt));
}

// No 0, O, 1, I or L, which people misread when typing a code from paper.
const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/** Sixteen characters from 31, about 79 bits, shown as four groups of four. */
function recoveryCode(): string {
	let raw = "";
	for (let i = 0; i < 16; i++)
		raw += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
	return raw.match(/.{4}/g)?.join("-") ?? raw;
}

export function generateRecoveryCodes(): string[] {
	return Array.from({ length: RECOVERY_CODE_COUNT }, recoveryCode);
}

/**
 * The stored form of a recovery code. The codes are long and random, so a
 * plain SHA-256 is enough; spaces, dashes and case are ignored.
 */
export function hashRecoveryCode(code: string): string {
	return sha256Hex(normalRecoveryCode(code));
}

function normalRecoveryCode(code: string): string {
	return code.replace(/[\s-]/g, "").toUpperCase();
}

const RECOVERY_CODE_SHAPE = new RegExp(`^[${RECOVERY_ALPHABET}]{16}$`);

/**
 * Whether a typed code is shaped like a recovery code, which may still be
 * checked once the account's wrong-code count refuses (ADR 0053).
 */
export function isRecoveryCodeShape(code: string): boolean {
	return RECOVERY_CODE_SHAPE.test(normalRecoveryCode(code));
}

/**
 * Use one of the account's unused recovery codes, and nothing else. The
 * match is consumed in the same conditional update that finds it, so
 * parallel requests cannot use one code twice.
 */
export async function useRecoveryCode(
	db: Kysely<Database>,
	userId: string,
	code: string,
	nowMs: number = Date.now(),
): Promise<SecondFactorCheck> {
	const used = await db
		.updateTable("user_recovery_codes")
		.set({ used_at: new Date(nowMs).toISOString() })
		.where("user_id", "=", userId)
		.where("code_hash", "=", hashRecoveryCode(code))
		.where("used_at", "is", null)
		.executeTakeFirst();
	return used.numUpdatedRows > 0n
		? { ok: true, method: "recovery_code" }
		: { ok: false };
}

export interface EnrolTotpInput {
	userId: string;
	secret: Buffer;
	label: string;
	/** The step of the code that confirmed it, so that code cannot be used again. */
	step: number;
	/** The session that enrolled, which has passed the check by doing so. */
	sessionId: string;
	actor: string;
	metadata: Record<string, unknown>;
}

/** A confirmed factor of either kind, as `storeFactor` writes it. */
export interface NewFactor {
	userId: string;
	kind: "totp" | "webauthn";
	/** The sealed TOTP secret, or a passkey's public record. */
	secret: string;
	label: string;
	/** The last TOTP step, or a passkey's sign count. */
	lastStep: number;
	/** The session that enrolled, which has passed the check by doing so. */
	sessionId: string;
	actor: string;
	metadata: Record<string, unknown>;
}

/** Replace an account's recovery codes inside a transaction; returns the new ones in plain text. */
async function writeRecoveryCodes(
	trx: Kysely<Database>,
	userId: string,
): Promise<string[]> {
	const codes = generateRecoveryCodes();
	await trx.deleteFrom("user_recovery_codes").where("user_id", "=", userId).execute();
	await trx
		.insertInto("user_recovery_codes")
		.values(
			codes.map((code) => ({ user_id: userId, code_hash: hashRecoveryCode(code) })),
		)
		.execute();
	return codes;
}

/** Lock the account's row, so its factor changes happen one at a time. */
async function lockAccount(trx: Kysely<Database>, userId: string): Promise<void> {
	await trx
		.selectFrom("users")
		.select("id")
		.where("id", "=", userId)
		.forUpdate()
		.execute();
}

/**
 * Under the account's lock, whether the enrolling session still stands: it
 * was not ended meanwhile, and, at the enrolment gate, no other session gave
 * the account a factor first (SPEC.md section 5.3).
 */
async function sessionStillEnrols(
	trx: Kysely<Database>,
	userId: string,
	sessionId: string,
): Promise<boolean> {
	const session = await trx
		.selectFrom("sessions")
		.select("second_factor_at")
		.where("id", "=", sessionId)
		.where("user_id", "=", userId)
		// Sign-out-everywhere and the admin reset delete sessions without the
		// account's lock, so wait for a delete still in flight.
		.forUpdate()
		.executeTakeFirst();
	if (!session) return false;
	if (session.second_factor_at !== null) return true;
	const factor = await trx
		.selectFrom("user_second_factors")
		.select("id")
		.where("user_id", "=", userId)
		.executeTakeFirst();
	return factor === undefined;
}

/**
 * Store a confirmed factor and a fresh set of recovery codes, mark a
 * session still at the enrolment gate as checked, and audit it, in one transaction. Returns the codes,
 * the only time they exist in plain text, or "session_ended", having
 * written nothing, when the session no longer stands. Accepts the db or a
 * transaction.
 */
export async function storeFactor(
	db: Kysely<Database>,
	input: NewFactor,
): Promise<string[] | "session_ended"> {
	if (!db.isTransaction) {
		return db.transaction().execute((trx) => storeFactor(trx, input));
	}
	await lockAccount(db, input.userId);
	if (!(await sessionStillEnrols(db, input.userId, input.sessionId))) {
		return "session_ended";
	}
	const now = new Date().toISOString();
	const factor = await db
		.insertInto("user_second_factors")
		.values({
			user_id: input.userId,
			kind: input.kind,
			secret: input.secret,
			label: input.label,
			last_step: input.lastStep,
			last_used_at: now,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	const codes = await writeRecoveryCodes(db, input.userId);
	await db
		.updateTable("sessions")
		.set({ second_factor_at: now })
		.where("id", "=", input.sessionId)
		// Only the enrolment gate counts as a proof; adding a factor later proves nothing.
		.where("second_factor_at", "is", null)
		.execute();
	await recordAudit(db, {
		actor: input.actor,
		target: input.userId,
		action: "auth.second_factor_enrolled",
		result: "ok",
		metadata: { ...input.metadata, kind: input.kind, factorId: factor.id },
	});
	return codes;
}

/**
 * Store a confirmed TOTP factor, sealed for this account (see
 * `storeFactor`). A started enrolment is used up by the factor it makes:
 * under the account's lock, a secret the account already holds is refused,
 * so parallel or repeated confirmations make one factor and one set of
 * recovery codes. Returns null when refused, and "session_ended" as
 * `storeFactor` does. Accepts the db or a transaction.
 */
export async function enrolTotp(
	db: Kysely<Database>,
	key: Buffer,
	input: EnrolTotpInput,
): Promise<string[] | null | "session_ended"> {
	if (!db.isTransaction) {
		return db.transaction().execute((trx) => enrolTotp(trx, key, input));
	}
	await lockAccount(db, input.userId);
	const held = await db
		.selectFrom("user_second_factors")
		.select("secret")
		.where("user_id", "=", input.userId)
		.where("kind", "=", "totp")
		.execute();
	const context = storedContext(input.userId);
	if (held.some((f) => openSecret(key, f.secret, context)?.equals(input.secret))) {
		return null;
	}
	return storeFactor(db, {
		userId: input.userId,
		kind: "totp",
		secret: sealSecret(key, input.secret, context),
		label: input.label,
		lastStep: input.step,
		sessionId: input.sessionId,
		actor: input.actor,
		metadata: input.metadata,
	});
}

/**
 * New recovery codes for an account that has a factor; the old ones stop
 * working at once. Returns null when the account has no factor. Accepts the
 * db or a transaction.
 */
export async function replaceRecoveryCodes(
	db: Kysely<Database>,
	userId: string,
	actor: string,
	metadata: Record<string, unknown>,
): Promise<string[] | null> {
	if (!db.isTransaction) {
		return db
			.transaction()
			.execute((trx) => replaceRecoveryCodes(trx, userId, actor, metadata));
	}
	const factors = await db
		.selectFrom("user_second_factors")
		.select("id")
		.where("user_id", "=", userId)
		.forUpdate()
		.execute();
	if (factors.length === 0) return null;
	const codes = await writeRecoveryCodes(db, userId);
	await recordAudit(db, {
		actor,
		target: userId,
		action: "auth.second_factor_recovery_codes_replaced",
		result: "ok",
		metadata,
	});
	return codes;
}

export type SecondFactorCheck =
	| { ok: true; method: "totp" | "recovery_code" | "webauthn" }
	| { ok: false };

/**
 * Check a code against the account's TOTP factors, then its unused
 * recovery codes. A match is consumed in the same conditional update that
 * finds it, so parallel requests cannot use one code twice.
 */
export async function checkSecondFactor(
	db: Kysely<Database>,
	key: Buffer,
	userId: string,
	code: string,
	nowMs: number = Date.now(),
): Promise<SecondFactorCheck> {
	const typed = code.replace(/\s/g, "");
	const now = new Date(nowMs).toISOString();
	if (/^\d{6}$/.test(typed)) {
		const factors = await db
			.selectFrom("user_second_factors")
			.select(["id", "secret", "last_step"])
			.where("user_id", "=", userId)
			.where("kind", "=", "totp")
			.execute();
		for (const factor of factors) {
			const secret = openSecret(key, factor.secret, storedContext(userId));
			if (!secret) continue;
			const lastStep = factor.last_step === null ? null : Number(factor.last_step);
			const step = matchTotp(secret, typed, nowMs, lastStep);
			if (step === null) continue;
			const used = await db
				.updateTable("user_second_factors")
				.set({ last_step: step, last_used_at: now })
				.where("id", "=", factor.id)
				.where((eb) =>
					eb.or([eb("last_step", "is", null), eb("last_step", "<", String(step))]),
				)
				.executeTakeFirst();
			if (used.numUpdatedRows > 0n) return { ok: true, method: "totp" };
		}
		return { ok: false };
	}
	return useRecoveryCode(db, userId, typed, nowMs);
}

/**
 * Whether an account must have a second factor: it signs in with a Dex
 * local password (SPEC.md section 24.13). Course accounts, and Dex's other
 * connectors such as Entra or Google, leave it to the provider. Dex is the
 * only non-course issuer (ADR 0031), so the subject decides.
 */
export function accountNeedsSecondFactor(row: {
	oidc_issuer: string;
	oidc_subject: string;
}): boolean {
	return !isCourseIssuer(row.oidc_issuer) && dexLocalUserId(row.oidc_subject) !== null;
}

/**
 * Whether a session must pass the second-factor check. A course launch into
 * a linked account is exempt because the link itself could be made only
 * with a verified second factor (SPEC.md section 24.13, ADR 0026); such a
 * session can never manage the account's factors.
 */
export function secondFactorApplies(row: {
	oidc_issuer: string;
	oidc_subject: string;
	method: string;
}): boolean {
	return row.method !== "lti" && accountNeedsSecondFactor(row);
}

/** Mark a session as having passed the second-factor check. */
export async function markSecondFactorPassed(
	db: Kysely<Database>,
	sessionId: string,
): Promise<void> {
	await db
		.updateTable("sessions")
		.set({ second_factor_at: new Date().toISOString() })
		.where("id", "=", sessionId)
		.execute();
}

/**
 * Remove every second factor and recovery code of an account, for someone
 * who lost theirs (SPEC.md section 24.13). Its sessions must enrol again
 * at their next request. `actor` is the audit actor, such as `user:<id>`
 * or `host:root`. Accepts the db or a transaction.
 */
export async function resetSecondFactor(
	db: Kysely<Database>,
	userId: string,
	actor: string,
): Promise<void> {
	if (!db.isTransaction) {
		await db.transaction().execute((trx) => resetSecondFactor(trx, userId, actor));
		return;
	}
	// The account's row first, as the enrolment confirm takes it, so the two
	// cannot each hold what the other waits for (SPEC.md section 24).
	await lockAccount(db, userId);
	await db.deleteFrom("user_second_factors").where("user_id", "=", userId).execute();
	await db.deleteFrom("user_recovery_codes").where("user_id", "=", userId).execute();
	await db
		.updateTable("sessions")
		.set({ second_factor_at: null })
		.where("user_id", "=", userId)
		.execute();
	await recordAudit(db, {
		actor,
		target: userId,
		action: "auth.second_factor_reset",
		result: "ok",
		metadata: {},
	});
}
