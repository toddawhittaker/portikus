import { z } from "zod";
import { PasskeyCredential, Role } from "./auth.js";

/**
 * API keys for administrators and instructors (SPEC.md sections 24.8 and
 * 24.13). A key's secret appears once, in the answer that creates it or
 * renews it with a new secret; every other answer carries only its prefix.
 */

/** Every key starts with this, so a leaked one is easy to recognise and scan for. */
export const API_KEY_PREFIX = "portikus_";

/** One ordered level: destructive includes write includes read. */
export const ApiKeyScope = z.enum(["read", "write", "destructive"]);
export type ApiKeyScope = z.infer<typeof ApiKeyScope>;

/** Days a key lasts; null means it never expires. */
export const ApiKeyPeriod = z.union([
	z.literal(7),
	z.literal(30),
	z.literal(90),
	z.null(),
]);
export type ApiKeyPeriod = z.infer<typeof ApiKeyPeriod>;

/** Dex local-password accounts choose any of these. */
export const API_KEY_PERIODS_LOCAL: readonly ApiKeyPeriod[] = [7, 30, 90, null];
/** SSO and course-launch accounts get this one only. */
export const API_KEY_PERIOD_DEFAULT = 30;

/** The longest a destructive key may last: it never goes without an expiry (SPEC.md section 20.4). */
export const DESTRUCTIVE_KEY_MAX_DAYS = 30;

/** Whether a key of this scope may have this period. */
export function periodAllowsScope(period: ApiKeyPeriod, scope: ApiKeyScope): boolean {
	return (
		scope !== "destructive" || (period !== null && period <= DESTRUCTIVE_KEY_MAX_DAYS)
	);
}

/** The periods an account may choose for a key of this scope. */
export function keyPeriodsForScope(
	periods: readonly ApiKeyPeriod[],
	scope: ApiKeyScope,
): ApiKeyPeriod[] {
	return periods.filter((period) => periodAllowsScope(period, scope));
}

/** Expired keys can be renewed; revoked keys never. */
export const ApiKeyState = z.enum(["active", "expired", "revoked"]);
export type ApiKeyState = z.infer<typeof ApiKeyState>;

/** One key as its owner sees it. */
export const ApiKey = z.object({
	id: z.string().uuid(),
	name: z.string(),
	/** The start of the key, enough to tell keys apart. */
	prefix: z.string(),
	scope: ApiKeyScope,
	periodDays: ApiKeyPeriod,
	state: ApiKeyState,
	createdAt: z.string().datetime(),
	/** Null means the key never expires. */
	expiresAt: z.string().datetime().nullable(),
	lastUsedAt: z.string().datetime().nullable(),
	revokedAt: z.string().datetime().nullable(),
});
export type ApiKey = z.infer<typeof ApiKey>;

/** One key as an administrator sees it, with whose it is. */
export const AdminApiKey = ApiKey.extend({
	owner: z.object({
		id: z.string().uuid(),
		displayName: z.string(),
		role: Role,
	}),
});
export type AdminApiKey = z.infer<typeof AdminApiKey>;

/** The answer that carries a secret: shown once and never again. */
export const CreatedApiKey = z.object({ key: ApiKey, secret: z.string() });
export type CreatedApiKey = z.infer<typeof CreatedApiKey>;

export const ApiKeyList = z.object({
	keys: z.array(ApiKey),
	/** The periods this account may choose, so the dialog offers only those. */
	periods: z.array(ApiKeyPeriod),
});
export type ApiKeyList = z.infer<typeof ApiKeyList>;

export const AdminApiKeyList = z.object({ keys: z.array(AdminApiKey) });
export type AdminApiKeyList = z.infer<typeof AdminApiKeyList>;

/** The second-factor proof a Dex local-password account sends with an action that issues a secret. */
const secondFactorProof = {
	code: z.string().trim().min(1).max(64).optional(),
	credential: PasskeyCredential.optional(),
};

/** A code or a passkey answer, never both. */
function oneProofOnly(body: { code?: string | undefined; credential?: unknown }) {
	return body.code === undefined || body.credential === undefined;
}
const ONE_PROOF_MESSAGE = { message: "Send a code or a passkey, not both." };

/**
 * `POST /me/api-keys`. A Dex local-password account also sends the code or
 * the passkey answer that proves its second factor; never both.
 */
export const CreateApiKeyRequest = z
	.object({
		name: z.string().trim().min(1).max(100),
		scope: ApiKeyScope.default("read"),
		periodDays: ApiKeyPeriod.default(API_KEY_PERIOD_DEFAULT),
		...secondFactorProof,
	})
	.strict()
	.refine(oneProofOnly, ONE_PROOF_MESSAGE)
	.refine((body) => periodAllowsScope(body.periodDays, body.scope), {
		message: `A destructive key expires within ${DESTRUCTIVE_KEY_MAX_DAYS} days.`,
		path: ["periodDays"],
	});
export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequest>;

/**
 * `POST /me/api-keys/:id/rotate`: a new secret is as sensitive as a new key, so
 * it takes the same proof as `POST /me/api-keys` (SPEC.md section 24.13).
 */
export const RotateApiKeyRequest = z
	.object(secondFactorProof)
	.strict()
	.refine(oneProofOnly, ONE_PROOF_MESSAGE);
export type RotateApiKeyRequest = z.infer<typeof RotateApiKeyRequest>;

/**
 * One staff change a key made that is still in effect (SPEC.md section 20.4):
 * a staff role grant, a staff invitation, or a staff account re-enabled. `id`
 * is the change's audit row, which an expire or revoke names to undo it.
 */
export const KeyStaffChange = z.object({
	id: z.number().int().positive(),
	keyId: z.string().uuid(),
	kind: z.enum(["role_grant", "invitation", "reenable"]),
	/** The role granted or invited, or the re-enabled account's role then. */
	role: z.enum(["administrator", "instructor"]),
	/** The account changed; null for an invitation nobody has claimed. */
	userId: z.string().uuid().nullable(),
	/** The invitation, for an invitation. */
	invitationId: z.string().uuid().nullable(),
	/** Who the change reached: the account's or the invitation's name and email. */
	displayName: z.string(),
	email: z.string().nullable(),
	at: z.string().datetime(),
});
export type KeyStaffChange = z.infer<typeof KeyStaffChange>;

/**
 * `GET /me/api-keys/:id/staff-changes` and `GET /admin/api-keys/staff-changes`:
 * what an expire or revoke would offer to undo, newest first.
 */
export const KeyStaffChangeList = z.object({ changes: z.array(KeyStaffChange) });
export type KeyStaffChangeList = z.infer<typeof KeyStaffChangeList>;

/** `GET /admin/api-keys/staff-changes`: one key, one person's keys, or every key. */
export const KeyStaffChangeQuery = z
	.object({
		keyId: z.string().uuid().optional(),
		userId: z.string().uuid().optional(),
	})
	.strict()
	.refine((query) => query.keyId === undefined || query.userId === undefined, {
		message: "Name a key or a person, not both.",
	});
export type KeyStaffChangeQuery = z.infer<typeof KeyStaffChangeQuery>;

/** The body of an expire or revoke: the staff changes to undo, by `KeyStaffChange.id`. */
export const ApiKeyActionRequest = z
	.object({
		undo: z.array(z.number().int().positive()).max(1000).default([]),
	})
	.strict();
export type ApiKeyActionRequest = z.infer<typeof ApiKeyActionRequest>;

/** How many keys an expire or revoke action changed, and what it undid. */
export const ApiKeyActionResult = z.object({
	affected: z.number().int().nonnegative(),
	/** The ids of the staff changes undone. */
	undone: z.array(z.number().int().positive()).default([]),
	/** The ones asked for that were not undone, each with why. */
	notUndone: z
		.array(z.object({ id: z.number().int().positive(), message: z.string() }))
		.default([]),
});
export type ApiKeyActionResult = z.infer<typeof ApiKeyActionResult>;
