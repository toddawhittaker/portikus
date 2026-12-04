import {
	isStaff,
	type KeyTarget,
	type RoleChange,
	revokeAdministrator,
	revokeInstructor,
} from "@portikus/auth";
import type { KeyStaffChange } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { type Kysely, sql } from "kysely";
import { INSTALL_ADMIN_REFUSAL, isInstallAdmin } from "../admin/install-admin.js";
import { disableUser } from "../admin/users.js";
import { revokeKeys } from "./actions.js";

/**
 * What a key did to staff authority that still stands, and its undo (SPEC.md
 * section 20.4, Key states). The list is read from the audit rows the key's
 * own requests wrote, matched against each account's and invitation's state
 * now. Undoing runs as the signed-in administrator and writes its own rows.
 */

/** The audit actions that record a staff change a key can make. */
const ROLE_CHANGED = "user.role_changed";
const INVITED = "admin.invitation_created";
const ENABLED = "user.enabled";
const INVITATION_TARGET = "invitation:";

type StaffRole = KeyStaffChange["role"];

function staffRole(value: unknown): StaffRole | null {
	return value === "administrator" || value === "instructor" ? value : null;
}

/** The ids of the keys an expire or revoke reaches, whatever their state. */
async function keyIdsOf(db: Kysely<Database>, target: KeyTarget): Promise<string[]> {
	let query = db.selectFrom("api_keys").select("id");
	if ("keyId" in target) {
		query = query.where("id", "=", target.keyId);
		if (target.ownerId !== undefined)
			query = query.where("user_id", "=", target.ownerId);
	} else if ("userId" in target) {
		query = query.where("user_id", "=", target.userId);
	}
	return (await query.execute()).map((row) => row.id);
}

/** Whether a later administrator's role change to `userId` replaced the one in row `afterId`. */
async function roleChangedSince(
	db: Kysely<Database>,
	userId: string,
	afterId: number,
): Promise<boolean> {
	const later = await db
		.selectFrom("audit_events")
		.select("id")
		.where("action", "=", ROLE_CHANGED)
		.where("result", "=", "ok")
		.where("target", "=", userId)
		.where("id", ">", afterId)
		.where(sql<string>`metadata->>'source'`, "=", "admin")
		.executeTakeFirst();
	return later !== undefined;
}

/** Whether `userId` still holds the `role` grant written in row `rowId`. */
async function grantStands(
	db: Kysely<Database>,
	userId: string,
	role: StaffRole,
	rowId: number,
): Promise<boolean> {
	const user = await db
		.selectFrom("users")
		.select("granted_role")
		.where("id", "=", userId)
		.executeTakeFirst();
	return user?.granted_role === role && !(await roleChangedSince(db, userId, rowId));
}

/** How many times `userId` was disabled after row `afterId`. */
async function disablesSince(
	db: Kysely<Database>,
	userId: string,
	afterId: number,
): Promise<number> {
	const row = await db
		.selectFrom("audit_events")
		.select((eb) => eb.fn.countAll<string>().as("n"))
		.where("action", "=", "user.disabled")
		.where("result", "=", "ok")
		.where("target", "=", userId)
		.where("id", ">", afterId)
		.executeTakeFirstOrThrow();
	return Number(row.n);
}

async function account(db: Kysely<Database>, userId: string) {
	return db
		.selectFrom("users")
		.select(["display_name", "email", "disabled_at"])
		.where("id", "=", userId)
		.executeTakeFirst();
}

/**
 * Every staff grant, staff invitation and staff re-enable the target's keys
 * made that is still in effect, newest first.
 */
export async function listKeyStaffChanges(
	db: Kysely<Database>,
	target: KeyTarget,
): Promise<KeyStaffChange[]> {
	const keyIds = await keyIdsOf(db, target);
	if (keyIds.length === 0) return [];
	const rows = await db
		.selectFrom("audit_events")
		.select(["id", "api_key_id", "action", "target", "metadata", "at"])
		.where("api_key_id", "in", keyIds)
		.where("result", "=", "ok")
		.where("action", "in", [ROLE_CHANGED, INVITED, ENABLED])
		.orderBy("id", "desc")
		.execute();
	const changes: KeyStaffChange[] = [];
	for (const row of rows) {
		const change = await stillInEffect(db, row);
		if (change) changes.push(change);
	}
	return changes;
}

type ChangeRow = {
	id: number;
	api_key_id: string | null;
	action: string;
	target: string;
	metadata: Record<string, unknown> | null;
	at: Date;
};

type Base = Pick<KeyStaffChange, "id" | "keyId" | "at">;

async function standingGrant(
	db: Kysely<Database>,
	row: ChangeRow,
	base: Base,
): Promise<KeyStaffChange | null> {
	const metadata = row.metadata ?? {};
	const role = staffRole(metadata.to);
	if (!role || metadata.source !== "admin" || metadata.from === metadata.to)
		return null;
	if (!(await grantStands(db, row.target, role, row.id))) return null;
	const user = await account(db, row.target);
	if (!user) return null;
	return {
		...base,
		kind: "role_grant",
		role,
		userId: row.target,
		invitationId: null,
		displayName: user.display_name,
		email: user.email,
	};
}

async function standingInvitation(
	db: Kysely<Database>,
	row: ChangeRow,
	base: Base,
): Promise<KeyStaffChange | null> {
	const role = staffRole(row.metadata?.role);
	if (!role || !row.target.startsWith(INVITATION_TARGET)) return null;
	const invitationId = row.target.slice(INVITATION_TARGET.length);
	const invitation = await db
		.selectFrom("account_invitations")
		.select(["display_name", "email", "claimed_by", "claimed_at", "revoked_at"])
		.where("id", "=", invitationId)
		.executeTakeFirst();
	if (!invitation || invitation.revoked_at !== null) return null;
	const claimant = invitation.claimed_by;
	// A claimed invitation stands while the account it made keeps the invited grant.
	if (invitation.claimed_at !== null) {
		if (!claimant || !(await grantStands(db, claimant, role, row.id))) return null;
	}
	return {
		...base,
		kind: "invitation",
		role,
		userId: claimant,
		invitationId,
		displayName: invitation.display_name,
		email: invitation.email,
	};
}

async function standingReenable(
	db: Kysely<Database>,
	row: ChangeRow,
	base: Base,
): Promise<KeyStaffChange | null> {
	const role = staffRole(row.metadata?.role);
	if (!role || row.metadata?.staffReenable !== true) return null;
	const user = await account(db, row.target);
	if (!user || user.disabled_at !== null) return null;
	if ((await disablesSince(db, row.target, row.id)) > 0) return null;
	return {
		...base,
		kind: "reenable",
		role,
		userId: row.target,
		invitationId: null,
		displayName: user.display_name,
		email: user.email,
	};
}

const STANDING: Record<
	string,
	(db: Kysely<Database>, row: ChangeRow, base: Base) => Promise<KeyStaffChange | null>
> = {
	[ROLE_CHANGED]: standingGrant,
	[INVITED]: standingInvitation,
	[ENABLED]: standingReenable,
};

/**
 * Whether the change in audit row `id`, made by key `keyId`, is still in
 * effect. Run inside the undo's transaction once the account is locked, so a
 * browser change made since the list was read is not undone by mistake.
 */
async function stillStands(
	trx: Kysely<Database>,
	change: KeyStaffChange,
): Promise<boolean> {
	const row = await trx
		.selectFrom("audit_events")
		.select(["id", "api_key_id", "action", "target", "metadata", "at"])
		.where("id", "=", change.id)
		.where("api_key_id", "=", change.keyId)
		.where("result", "=", "ok")
		.executeTakeFirst();
	return row !== undefined && (await stillInEffect(trx, row)) !== null;
}

/**
 * Lock the account and every enabled administrator, in id order, as
 * revokeAdministrator and disableUser do, so the re-check and the undo see
 * the same state and the locks are taken in the same order everywhere.
 */
async function lockAccount(trx: Kysely<Database>, userId: string): Promise<void> {
	await trx
		.selectFrom("users")
		.select("id")
		.where((eb) =>
			eb.or([
				eb("id", "=", userId),
				eb.and([eb("role", "=", "administrator"), eb("disabled_at", "is", null)]),
			]),
		)
		.orderBy("id")
		.forUpdate()
		.execute();
}

/** The change a row records, if it is a staff change still in effect. */
async function stillInEffect(
	db: Kysely<Database>,
	row: ChangeRow,
): Promise<KeyStaffChange | null> {
	const standing = STANDING[row.action];
	if (!standing) return null;
	return standing(db, row, {
		// The bigint id arrives from the driver as a string.
		id: Number(row.id),
		keyId: row.api_key_id ?? "",
		at: row.at.toISOString(),
	});
}

const ROLE_REFUSALS: Record<string, string> = {
	self: "You cannot remove your own role.",
	provider_administrator: "This administrator comes from the SSO provider's groups.",
	last_administrator: "At least one other enabled administrator must remain.",
	not_found: "The account no longer exists.",
};

const DISABLE_REFUSALS: Record<string, string> = {
	self: "You cannot disable your own account.",
	last_administrator: "At least one other enabled administrator must remain.",
	not_found: "The account no longer exists.",
};

const NO_LONGER = "This change is no longer in effect.";

/** Remove the staff grant a key made, as the demote and remove-instructor routes do. */
async function removeGrant(
	db: Kysely<Database>,
	actorId: string,
	change: KeyStaffChange & { userId: string },
	metadata: Record<string, unknown>,
): Promise<string | null> {
	const { userId, role } = change;
	return db.transaction().execute(async (trx) => {
		await lockAccount(trx, userId);
		if (!(await stillStands(trx, change))) return NO_LONGER;
		const result: ({ ok: true } & RoleChange) | { ok: false; reason: string } =
			role === "administrator"
				? await revokeAdministrator(trx, { actorId, targetId: userId })
				: await revokeInstructor(trx, userId);
		if (!result.ok) return ROLE_REFUSALS[result.reason] ?? NO_LONGER;
		await recordAudit(trx, {
			actor: `user:${actorId}`,
			target: userId,
			action: ROLE_CHANGED,
			result: "ok",
			metadata: { from: result.from, to: result.to, source: "admin", ...metadata },
		});
		// As on the demote route: a person left a student keeps no key.
		if (!isStaff(result.to)) {
			await revokeKeys(trx, { userId }, actorId, {
				reason: "role_removed",
				...metadata,
			});
		}
		return null;
	});
}

async function revokeInvitation(
	db: Kysely<Database>,
	actorId: string,
	invitationId: string,
	metadata: Record<string, unknown>,
): Promise<string | null> {
	return db.transaction().execute(async (trx) => {
		const revoked = await trx
			.updateTable("account_invitations")
			.set({ revoked_at: new Date().toISOString() })
			.where("id", "=", invitationId)
			.where("claimed_at", "is", null)
			.where("revoked_at", "is", null)
			.returning("id")
			.executeTakeFirst();
		if (!revoked) return NO_LONGER;
		await recordAudit(trx, {
			actor: `user:${actorId}`,
			target: `${INVITATION_TARGET}${invitationId}`,
			action: "admin.invitation_revoked",
			result: "ok",
			metadata,
		});
		return null;
	});
}

/** Thrown inside a disable to roll it back: the re-enable no longer stands. */
class NoLongerInEffect extends Error {}

async function disableAgain(
	db: Kysely<Database>,
	actorId: string,
	change: KeyStaffChange & { userId: string },
	metadata: Record<string, unknown>,
): Promise<string | null> {
	const { userId } = change;
	let result: Awaited<ReturnType<typeof disableUser>>;
	try {
		result = await disableUser(db, {
			actorId,
			targetId: userId,
			metadata,
			alsoInTransaction: async (trx) => {
				// The account is locked by now. A disable made since the list was
				// read wrote its own row, so any beyond this one means the re-enable
				// was already ended, and perhaps enabled again since.
				if ((await disablesSince(trx, userId, change.id)) !== 1) {
					throw new NoLongerInEffect();
				}
				// As on the disable route: a disabled person's keys never work again.
				await revokeKeys(trx, { userId }, actorId, {
					reason: "user_disabled",
					...metadata,
				});
			},
		});
	} catch (err) {
		if (err instanceof NoLongerInEffect) return NO_LONGER;
		throw err;
	}
	return result.ok ? null : (DISABLE_REFUSALS[result.reason] ?? NO_LONGER);
}

async function undoOne(
	db: Kysely<Database>,
	actorId: string,
	change: KeyStaffChange,
	metadata: Record<string, unknown>,
): Promise<string | null> {
	const tagged = { ...metadata, undoes: change.id, keyId: change.keyId };
	// Only the install administrator changes the install administrator (SPEC.md section 5.1).
	if (
		change.userId &&
		change.userId !== actorId &&
		(await isInstallAdmin(db, change.userId))
	) {
		return INSTALL_ADMIN_REFUSAL;
	}
	if (change.kind === "reenable" && change.userId) {
		return disableAgain(db, actorId, { ...change, userId: change.userId }, tagged);
	}
	if (change.kind === "invitation" && change.userId === null && change.invitationId) {
		return revokeInvitation(db, actorId, change.invitationId, tagged);
	}
	if (change.userId)
		return removeGrant(db, actorId, { ...change, userId: change.userId }, tagged);
	return NO_LONGER;
}

export interface UndoOutcome {
	undone: number[];
	notUndone: { id: number; message: string }[];
}

/**
 * Undo the named changes among the ones the target's keys made that are
 * still in effect. Each undo commits on its own with its audit rows, so one
 * refusal leaves the others done; an id not on the list, or a change undone
 * or replaced in the browser since the list was read, is reported, not
 * undone.
 */
export async function undoKeyStaffChanges(
	db: Kysely<Database>,
	target: KeyTarget,
	ids: readonly number[],
	actorId: string,
	metadata: Record<string, unknown>,
): Promise<UndoOutcome> {
	const outcome: UndoOutcome = { undone: [], notUndone: [] };
	if (ids.length === 0) return outcome;
	const standing = new Map(
		(await listKeyStaffChanges(db, target)).map((change) => [change.id, change]),
	);
	for (const id of new Set(ids)) {
		const change = standing.get(id);
		const refusal = change ? await undoOne(db, actorId, change, metadata) : NO_LONGER;
		if (refusal === null) outcome.undone.push(id);
		else outcome.notUndone.push({ id, message: refusal });
	}
	return outcome;
}
