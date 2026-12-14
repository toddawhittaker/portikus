import {
	grantAdministrator,
	grantInstructor,
	isStaff,
	LAST_ADMINISTRATOR_REFUSAL,
	type RoleChange,
	requireRole,
	requireUser,
	revokeAdministrator,
	revokeInstructor,
} from "@portikus/auth";
import {
	type AdminUserList,
	AdminUsersQuery,
	type AdminWorkspaceList,
	SetRetentionHoldRequest,
	UpdateAdminUserSettingsRequest,
	UpdatePlatformSettingsRequest,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { revokeAccountEmailTokens } from "../account-email/tokens.js";
import { capacityRefusal, loadHostCapacity } from "../admin/host-capacity.js";
import { refuseInstallAdminChange } from "../admin/install-admin.js";
import {
	applySettingsRequest,
	retentionUnwarnedCount,
	SETTINGS_COLUMNS,
	type SettingsAudit,
	type SettingsUpdate,
	throttleRefusal,
	toPlatformSettings,
} from "../admin/platform-settings.js";
import {
	disableUser,
	listAdminUsers,
	loadAdminUser,
	sendDisableRefusal,
	USER_COLUMNS,
} from "../admin/users.js";
import { queryAdminUsers } from "../admin/users-query.js";
import { revokeKeys } from "../api-keys/actions.js";
import { accountLabel, alertKeyStaffChange } from "../api-keys/staff-changes.js";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, UuidParam } from "../http.js";
import { requestMetadata } from "../sessions/start-session.js";
import { requireStepUp } from "../sessions/step-up.js";
import { REMOVED_NAMESPACE } from "../site/removed-namespace.js";
import { knownCodeHelpLanguages } from "../site/switches.js";
import { workspaceViews } from "../workspaces/workspace-view.js";
import { closeLanguageServerSockets } from "./language-servers.js";

const adminOnly = { preHandler: requireRole("administrator") };

const ACCOUNT_REMOVED = "This account was removed and cannot be enabled again.";

/** Administrator-only views and settings (SPEC.md §5.2, §6.4). */
export function registerAdminRoutes(app: FastifyInstance, deps: ServerDeps): void {
	const { db, config } = deps;
	const loadUser = (id: string) => loadAdminUser(deps, id);
	app.get("/admin/workspaces", adminOnly, async () => {
		const rows = await db
			.selectFrom("workspaces")
			.selectAll()
			.orderBy("created_at")
			.execute();

		const workspaces = await workspaceViews(db, config, rows);

		const body: AdminWorkspaceList = { workspaces };
		return body;
	});

	// The platform-wide grace period.
	app.get("/admin/settings", adminOnly, async (_request, reply) => {
		const row = await db
			.selectFrom("settings")
			.select(SETTINGS_COLUMNS)
			.where("id", "=", 1)
			.executeTakeFirst();
		if (!row) {
			return sendError(reply, 404, "NOT_FOUND", "Platform settings are not set yet");
		}
		return toPlatformSettings(row, await retentionUnwarnedCount(db));
	});

	// The worker picks up a change at its next sweep.
	app.put("/admin/settings", adminOnly, async (request, reply) => {
		const user = requireUser(request);

		const body = parseOr400(UpdatePlatformSettingsRequest, request.body ?? {}, reply);
		if (!body) return reply;

		const before = await db
			.selectFrom("settings")
			.select(SETTINGS_COLUMNS)
			.where("id", "=", 1)
			.executeTakeFirst();
		if (!before) {
			return sendError(reply, 404, "NOT_FOUND", "Platform settings are not set yet");
		}
		// Only a value that changes is checked, so a save of the whole section
		// works while the host has not reported yet.
		const capacity = capacityRefusal(
			{
				cpu: body.workspaceCpu !== before.workspace_cpu ? body.workspaceCpu : undefined,
				memoryMiB:
					body.workspaceMemoryMiB !== before.workspace_memory_mib
						? body.workspaceMemoryMiB
						: undefined,
			},
			await loadHostCapacity(db),
			true,
		);
		if (capacity)
			return sendError(reply, capacity.status, capacity.code, capacity.message);
		// Account email carries sign-in links, so switching it is a listed
		// sign-in change (SPEC.md section 5.3), and the retention period
		// decides when student data is deleted for good (section 25.10); the
		// other settings are not.
		const changesEmail =
			body.accountEmailEnabled !== undefined &&
			body.accountEmailEnabled !== before.account_email_enabled;
		const changesRetention =
			body.studentRetentionMonths !== undefined &&
			body.studentRetentionMonths !== before.student_retention_months;
		if (
			(changesEmail || changesRetention) &&
			!(await requireStepUp(db, request, reply, { kind: "window" }))
		) {
			return reply;
		}

		// The change and its audit rows commit together (SPEC.md §24.11).
		const saved = await db.transaction().execute(async (trx) => {
			// Read again under the row lock, so a save made meanwhile is the
			// base this one builds on: two new statements are two versions.
			const current = await trx
				.selectFrom("settings")
				.select(SETTINGS_COLUMNS)
				.where("id", "=", 1)
				.forUpdate()
				.executeTakeFirstOrThrow();
			// Only the fields the request names are written; the rest keep their value.
			const changes: SettingsUpdate = {
				updated_at: new Date().toISOString(),
				updated_by: user.id,
			};
			const audits: SettingsAudit[] = [];
			const refusal = throttleRefusal(current, body);
			if (refusal) return { refusal, row: null };
			applySettingsRequest(changes, audits, current, body);

			const row = await trx
				.updateTable("settings")
				.set(changes)
				.where("id", "=", 1)
				.returning(SETTINGS_COLUMNS)
				.executeTakeFirstOrThrow();
			for (const audit of audits) {
				await recordAudit(trx, {
					actor: `user:${user.id}`,
					target: "settings",
					action: audit.action,
					result: "ok",
					metadata: {
						...audit.details,
						ip: request.ip,
						userAgent: request.headers["user-agent"] ?? null,
					},
				});
			}
			return { refusal: null, row };
		});
		if (saved.row === null) {
			return sendError(reply, 400, "VALIDATION_FAILED", saved.refusal);
		}
		const updated = saved.row;

		// After the commit, so a socket never closes for a change that did not stick.
		closeLanguageServerSockets(
			knownCodeHelpLanguages(before.code_help_languages).filter(
				(language) => !updated.code_help_languages.includes(language),
			),
		);

		return toPlatformSettings(updated, await retentionUnwarnedCount(db));
	});

	app.get("/admin/users", adminOnly, async (request, reply) => {
		const query = parseOr400(
			AdminUsersQuery,
			request.query,
			reply,
			"invalid users query",
		);
		if (!query) return reply;
		// Markers are computed over every account; only then does a page cut the list.
		const page = queryAdminUsers(await listAdminUsers(deps), query);
		const body: AdminUserList = { ...page, dexUsers: deps.dex !== undefined };
		return body;
	});

	// The one platform-side revocation (SPEC.md §20.1).
	app.post("/admin/users/:id/disable", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const refused = await refuseInstallAdminChange(db, {
			request,
			reply,
			actorId: actor.id,
			targetId: params.id,
			action: "user.disabled",
		});
		if (refused) return reply;
		const result = await disableUser(db, {
			actorId: actor.id,
			targetId: params.id,
			metadata: requestMetadata(request),
			// A disabled person's keys never work again (SPEC.md section 24.13).
			alsoInTransaction: async (trx) => {
				await revokeKeys(trx, { userId: params.id }, actor.id, {
					reason: "user_disabled",
					...requestMetadata(request),
				});
			},
		});
		if (!result.ok) return sendDisableRefusal(reply, result.reason);
		return loadUser(params.id);
	});

	/**
	 * One role route: run the grant or revoke in a transaction, audit
	 * `user.role_changed` only when the role actually changed, and answer a
	 * refusal with its message. A route that grants a staff role names it in
	 * `granted`, so a key that makes the grant raises the alert (SPEC.md
	 * section 20.4).
	 */
	function roleRoute<R extends string>(
		path: string,
		change: (
			trx: Kysely<Database>,
			actorId: string,
			targetId: string,
		) => Promise<({ ok: true } & RoleChange) | { ok: false; reason: R | "not_found" }>,
		refusals: Record<R, string>,
		granted?: "administrator" | "instructor",
	): void {
		app.post(path, adminOnly, async (request, reply) => {
			const actor = requireUser(request);
			const params = parseOr400(UuidParam, request.params, reply);
			if (!params) return;
			const id = params.id;
			const refused = await refuseInstallAdminChange(db, {
				request,
				reply,
				actorId: actor.id,
				targetId: id,
				action: "user.role_changed",
			});
			if (refused) return reply;
			const result = await db.transaction().execute(async (trx) => {
				const changed = await change(trx, actor.id, id);
				if (changed.ok && changed.from !== changed.to) {
					await recordAudit(trx, {
						actor: `user:${actor.id}`,
						target: id,
						action: "user.role_changed",
						result: "ok",
						metadata: {
							from: changed.from,
							to: changed.to,
							source: "admin",
							...requestMetadata(request),
						},
					});
					if (granted) {
						await alertKeyStaffChange(trx, request, {
							action: `granted the ${granted} role to`,
							target: await accountLabel(trx, id),
						});
					}
				}
				// A key is staff-only; once the person is a student it must not come back on a later promotion.
				if (changed.ok && changed.to === "student" && changed.from !== "student") {
					await revokeKeys(trx, { userId: id }, actor.id, {
						reason: "role_removed",
						...requestMetadata(request),
					});
				}
				return changed;
			});
			if (!result.ok) {
				if (result.reason === "not_found") {
					return sendError(reply, 404, "NOT_FOUND", "User not found");
				}
				return sendError(reply, 400, "VALIDATION_FAILED", refusals[result.reason]);
			}
			return loadUser(id);
		});
	}

	roleRoute(
		"/admin/users/:id/promote",
		(trx, _actorId, targetId) => grantAdministrator(trx, targetId),
		{ course_account: "Only SSO accounts can be administrators." },
		"administrator",
	);

	roleRoute(
		"/admin/users/:id/demote",
		(trx, actorId, targetId) => revokeAdministrator(trx, { actorId, targetId }),
		{
			self: "You cannot demote your own account.",
			provider_administrator:
				"This administrator comes from the SSO provider's groups.",
			not_administrator: "This account is not an administrator.",
			last_administrator: LAST_ADMINISTRATOR_REFUSAL,
		},
	);

	roleRoute(
		"/admin/users/:id/make-instructor",
		(trx, _actorId, targetId) => grantInstructor(trx, targetId),
		{
			course_account: "Only SSO accounts can be instructors.",
			granted_administrator: "Demote first.",
		},
		"instructor",
	);

	roleRoute(
		"/admin/users/:id/remove-instructor",
		(trx, _actorId, targetId) => revokeInstructor(trx, targetId),
		{ not_granted: "This account has no instructor grant." },
	);

	// Sign-in works again; nothing else changes.
	app.post("/admin/users/:id/enable", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const id = params.id;
		const updated = await db.transaction().execute(async (trx) => {
			// Locked, so a role change or a Remove cannot land between this read
			// and the write; the proof, alert and undo marker all follow it.
			const target = await trx
				.selectFrom("users")
				.select(["role", "disabled_at", "upstream_issuer"])
				.where("id", "=", id)
				.forUpdate()
				.executeTakeFirst();
			if (!target) return null;
			if (target.upstream_issuer === REMOVED_NAMESPACE) return "removed" as const;
			// Re-enabling a staff account is a listed sensitive action (SPEC.md section 5.3).
			if (
				isStaff(target.role) &&
				!(await requireStepUp(trx, request, reply, { kind: "window" }))
			) {
				return "refused" as const;
			}
			const staffReenable = isStaff(target.role) && target.disabled_at !== null;
			const now = new Date().toISOString();
			const row = await trx
				.updateTable("users")
				.set({ disabled_at: null, updated_at: now })
				.where("id", "=", id)
				.returning(USER_COLUMNS)
				.executeTakeFirstOrThrow();
			// No link sent before the disable comes back with the account.
			await revokeAccountEmailTokens(trx, id);
			await recordAudit(trx, {
				actor: `user:${actor.id}`,
				target: id,
				action: "user.enabled",
				result: "ok",
				// A staff re-enable is one a key's revoke or expire can list and undo (SPEC.md section 20.4).
				metadata: {
					...requestMetadata(request),
					...(staffReenable ? { staffReenable: true, role: row.role } : {}),
				},
			});
			if (staffReenable) {
				await alertKeyStaffChange(trx, request, {
					action: "re-enabled the staff account of",
					target: await accountLabel(trx, id),
				});
			}
			return row;
		});
		if (updated === "refused") return reply;
		if (updated === "removed") {
			return sendError(reply, 409, "ACCOUNT_REMOVED", ACCOUNT_REMOVED);
		}
		if (!updated) {
			return sendError(reply, 404, "NOT_FOUND", "User not found");
		}
		return loadUser(updated.id);
	});

	// Set or clear one user's override.
	app.put("/admin/users/:id/settings", adminOnly, async (request, reply) => {
		const actor = requireUser(request);

		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;

		const body = parseOr400(UpdateAdminUserSettingsRequest, request.body ?? {}, reply);
		if (!body) return reply;

		const before = await db
			.selectFrom("users")
			.select("shutdown_grace_seconds")
			.where("id", "=", params.id)
			.executeTakeFirst();
		if (!before) {
			return sendError(reply, 404, "NOT_FOUND", "User not found");
		}

		// The change and its audit row commit together (SPEC.md §24.11).
		const updated = await db.transaction().execute(async (trx) => {
			const row = await trx
				.updateTable("users")
				.set({
					shutdown_grace_seconds: body.shutdownGraceSeconds,
					updated_at: new Date().toISOString(),
				})
				.where("id", "=", params.id)
				.returning(USER_COLUMNS)
				.executeTakeFirstOrThrow();
			await recordAudit(trx, {
				actor: `user:${actor.id}`,
				target: params.id,
				action: "user.shutdown_grace_updated",
				result: "ok",
				metadata: {
					from: before.shutdown_grace_seconds,
					to: body.shutdownGraceSeconds,
					ip: request.ip,
					userAgent: request.headers["user-agent"] ?? null,
				},
			});
			return row;
		});

		return loadUser(updated.id);
	});

	/**
	 * An administrator's hold keeps one account out of retention (SPEC.md
	 * section 25.10). Setting it also drops any warning already sent, so
	 * lifting it later needs a fresh 30-day notice before any deletion.
	 */
	app.put("/admin/users/:id/retention-hold", adminOnly, async (request, reply) => {
		const actor = requireUser(request);
		const params = parseOr400(UuidParam, request.params, reply);
		if (!params) return;
		const body = parseOr400(SetRetentionHoldRequest, request.body ?? {}, reply);
		if (!body) return reply;

		const changed = await db.transaction().execute(async (trx) => {
			const before = await trx
				.selectFrom("users")
				.select("retention_hold")
				.where("id", "=", params.id)
				.forUpdate()
				.executeTakeFirst();
			if (!before) return null;
			if (before.retention_hold === body.hold) return false;
			await trx
				.updateTable("users")
				.set({
					retention_hold: body.hold,
					...(body.hold ? { retention_warned_at: null } : {}),
					updated_at: new Date().toISOString(),
				})
				.where("id", "=", params.id)
				.execute();
			await recordAudit(trx, {
				actor: `user:${actor.id}`,
				target: params.id,
				action: "user.retention_hold_updated",
				result: "ok",
				metadata: {
					from: before.retention_hold,
					to: body.hold,
					...requestMetadata(request),
				},
			});
			return true;
		});
		if (changed === null) return sendError(reply, 404, "NOT_FOUND", "User not found");
		return loadUser(params.id);
	});
}
