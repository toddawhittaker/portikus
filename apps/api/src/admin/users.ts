import { DEX_ACCOUNT_ISSUER, dexConnectorId, localDexUserId } from "@portikus/auth";
import { type AdminUser, Role } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import { revokeAccountEmailTokens } from "../account-email/tokens.js";
import type { ServerDeps } from "../deps.js";
import { sendError } from "../http.js";
import { clearPreviewLookups } from "../preview/store.js";
import { endSessions } from "../sessions/end-sessions.js";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";
import {
	countActiveByWorkspace,
	loadSiteNetworkMbit,
} from "../workspaces/workspace-view.js";
import { accountFlags, groupByEmail } from "./markers.js";
import { loadImageFacts, toWorkspaceSummary } from "./workspace-summary.js";

/** The users columns the administration pages read. */
export const USER_COLUMNS = [
	"id",
	"display_name",
	"email",
	"role",
	"provider_role",
	"granted_role",
	"disabled_at",
	"shutdown_grace_seconds",
	"preferred_username",
	"oidc_issuer",
	"last_login_at",
	"retention_hold",
] as const;

/** The users-row part of an AdminUser; markers and workspace are added by listAdminUsers. */
function toAdminUser(row: {
	id: string;
	display_name: string;
	email: string | null;
	role: string;
	provider_role: string;
	granted_role: string | null;
	disabled_at: Date | null;
	shutdown_grace_seconds: number | null;
	preferred_username: string | null;
	oidc_issuer: string;
	last_login_at: Date | null;
	retention_hold: boolean;
}): Omit<AdminUser, "markers" | "workspace" | "dexLocal" | "upstream"> {
	return {
		id: row.id,
		displayName: row.display_name,
		email: row.email,
		role: Role.parse(row.role),
		providerRole: Role.parse(row.provider_role),
		// The database check allows only these two values.
		grantedRole: row.granted_role as AdminUser["grantedRole"],
		disabledAt: row.disabled_at ? new Date(row.disabled_at).toISOString() : null,
		shutdownGraceSeconds: row.shutdown_grace_seconds,
		preferredUsername: row.preferred_username,
		issuer: row.oidc_issuer,
		lastLoginAt: row.last_login_at ? new Date(row.last_login_at).toISOString() : null,
		retentionHold: row.retention_hold,
	};
}

export type AdminUserDeps = Pick<ServerDeps, "db" | "config" | "dex" | "logger">;

/**
 * The user IDs of Dex's local passwords: an empty set when the site has no
 * Dex API, and "unknown" when Dex does not answer, so the list still loads.
 */
async function listDexUserIds(
	dex: ServerDeps["dex"],
	logger: ServerDeps["logger"],
): Promise<Set<string> | "unknown"> {
	if (!dex) return new Set();
	try {
		return new Set((await dex.listPasswords()).map((password) => password.userId));
	} catch {
		logger.warn("dex did not answer the password list");
		return "unknown";
	}
}

/**
 * A local Dex account this site manages. Under Dex in front of an upstream
 * provider, only the local (guest) accounts. An enabled account counts even
 * with no password in Dex, so an interrupted email change can be finished
 * from the list. While Dex does not answer, the subject alone decides.
 */
function isDexLocal(
	user: { oidc_issuer: string; oidc_subject: string; disabled_at: Date | null },
	dexUserIds: Set<string> | "unknown",
): boolean {
	const userId = localDexUserId(user);
	if (userId === null) return false;
	if (user.disabled_at === null) return true;
	return dexUserIds === "unknown" || dexUserIds.has(userId);
}

/**
 * The Dex connector of a single sign-on or LDAP account, or null for a
 * local password, a course account, or any other sign-in.
 */
export function upstreamConnector(user: {
	oidc_issuer: string;
	oidc_subject: string;
}): string | null {
	if (user.oidc_issuer !== DEX_ACCOUNT_ISSUER) return null;
	const connector = dexConnectorId(user.oidc_subject);
	return connector === null || connector === "local" ? null : connector;
}

/** Whether Remove may apply, or the account was removed already (SPEC.md section 24.13). */
function upstreamState(user: {
	oidc_issuer: string;
	oidc_subject: string;
	upstream_issuer: string | null;
}): AdminUser["upstream"] {
	if (upstreamConnector(user) === null) return null;
	return user.upstream_issuer === REMOVED_NAMESPACE ? "removed" : "active";
}

/** Every account with its markers and workspace. */
export async function listAdminUsers({
	db,
	config,
	dex,
	logger,
}: AdminUserDeps): Promise<AdminUser[]> {
	const users = await db
		.selectFrom("users")
		.select([...USER_COLUMNS, "oidc_subject", "upstream_issuer", "created_at"])
		.orderBy("display_name")
		.orderBy("id")
		.execute();
	const dexUserIds = await listDexUserIds(dex, logger);
	const workspaces = await db.selectFrom("workspaces").selectAll().execute();
	const links = await db.selectFrom("account_links").select("course_user_id").execute();
	const linked = new Set(links.map((row) => row.course_user_id));
	const active = await countActiveByWorkspace(db, config);
	const byOwner = new Map(workspaces.map((row) => [row.owner_user_id, row]));
	const facts = await loadImageFacts(db);
	const siteNetworkMbit = await loadSiteNetworkMbit(db);
	const defaults = {
		homeGiB: config.WORKSPACE_HOME_SIZE_GIB,
		dockerGiB: config.WORKSPACE_DOCKER_SIZE_GIB,
	};
	const flags = accountFlags(
		users.map((user) => ({
			id: user.id,
			email: user.email,
			lastLoginAt: user.last_login_at ? new Date(user.last_login_at) : null,
			createdAt: new Date(user.created_at),
		})),
		new Date(),
	);

	return groupByEmail(users).map((user) => {
		const workspace = byOwner.get(user.id);
		const flag = flags.get(user.id) ?? {
			duplicateEmail: false,
			stale: false,
			notSignedInYet: false,
		};
		return {
			...toAdminUser(user),
			markers: {
				disabled: user.disabled_at !== null,
				archived: Boolean(workspace?.archived_at),
				linked: linked.has(user.id),
				...flag,
			},
			dexLocal: isDexLocal(user, dexUserIds),
			upstream: upstreamState(user),
			workspace: workspace
				? toWorkspaceSummary(
						workspace,
						active.get(workspace.id) ?? 0,
						facts,
						defaults,
						siteNetworkMbit,
					)
				: null,
		};
	});
}

/** One account as the list shows it, or null when it does not exist. */
export async function loadAdminUser(
	deps: AdminUserDeps,
	id: string,
): Promise<AdminUser | null> {
	return (await listAdminUsers(deps)).find((user) => user.id === id) ?? null;
}

/** The answer to a Remove of an account that was removed already. */
const ALREADY_REMOVED = "This account was removed already.";

export type DisableRefusal = "self" | "not_found" | "last_administrator" | "removed";

/**
 * Disable an account: end its sessions and preview sessions, and those
 * launched through it as a linked course account, stop its
 * workspace, and audit `user.disabled` (SPEC.md §20.1). `alsoInTransaction`
 * runs last, inside the same transaction, so its failure undoes the rest.
 */
export async function disableUser(
	db: Kysely<Database>,
	input: {
		actorId: string;
		targetId: string;
		/** The request's metadata, recorded on the audit row as `user.enabled` does. */
		metadata: Record<string, unknown>;
		/** Refuse an account removed already, decided on the locked row (SPEC.md section 24.13). */
		refuseRemoved?: boolean;
		alsoInTransaction?: (trx: Kysely<Database>) => Promise<void>;
	},
): Promise<{ ok: true } | { ok: false; reason: DisableRefusal }> {
	const { actorId, targetId: id } = input;
	if (id === actorId) return { ok: false, reason: "self" };
	const before = await db
		.selectFrom("users")
		.select("disabled_at")
		.where("id", "=", id)
		.executeTakeFirst();
	if (!before) return { ok: false, reason: "not_found" };

	// Every effect and its audit row commit together (SPEC.md §24.11).
	const result = await db.transaction().execute(async (trx) => {
		// Lock every enabled administrator plus the target, so two administrators
		// disabling each other at once cannot both succeed.
		const locked = await trx
			.selectFrom("users")
			.select(["id", "role", "disabled_at", "upstream_issuer"])
			.where((eb) =>
				eb.or([
					eb("id", "=", id),
					eb.and([eb("role", "=", "administrator"), eb("disabled_at", "is", null)]),
				]),
			)
			.orderBy("id")
			.forUpdate()
			.execute();
		const target = locked.find((user) => user.id === id);
		if (input.refuseRemoved && target?.upstream_issuer === REMOVED_NAMESPACE) {
			return { ok: false, reason: "removed" } as const;
		}
		const otherAdmins = locked.filter(
			(user) =>
				user.id !== id && user.role === "administrator" && user.disabled_at === null,
		);
		if (
			target?.role === "administrator" &&
			target.disabled_at === null &&
			otherAdmins.length === 0
		) {
			return { ok: false, reason: "last_administrator" } as const;
		}
		// The locked row decides: an Enable that committed since the first read must not be kept.
		const now = new Date().toISOString();
		await trx
			.updateTable("users")
			.set({ disabled_at: target?.disabled_at ? undefined : now, updated_at: now })
			.where("id", "=", id)
			.execute();
		// A launch through a linked course account belongs to the SSO account; its
		// preview sessions go with it (SPEC.md section 5.3).
		await endSessions(trx, { userId: id, includeCourseLaunches: true });
		await trx
			.updateTable("workspaces")
			.set({ desired_state: "stopped", updated_at: now })
			.where("owner_user_id", "=", id)
			.execute();
		await revokeAccountEmailTokens(trx, id);
		await recordAudit(trx, {
			actor: `user:${actorId}`,
			target: id,
			action: "user.disabled",
			result: "ok",
			metadata: input.metadata,
		});
		await input.alsoInTransaction?.(trx);
		return { ok: true } as const;
	});
	// Committed: the gateway's cached lookups would let an ended preview run
	// for two more seconds, as End every session also avoids.
	if (result.ok) clearPreviewLookups();
	return result;
}

/** The answer to a refused disable, shared by Disable and Remove. */
export function sendDisableRefusal(
	reply: FastifyReply,
	reason: DisableRefusal,
): FastifyReply {
	switch (reason) {
		case "not_found":
			return sendError(reply, 404, "NOT_FOUND", "User not found");
		case "self":
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"You cannot disable your own account.",
			);
		case "removed":
			return sendError(reply, 409, "ACCOUNT_REMOVED", ALREADY_REMOVED);
		case "last_administrator":
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"At least one other enabled administrator must remain.",
			);
	}
}
