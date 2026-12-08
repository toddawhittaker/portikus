import type { AuditEvent, AuditExportRequest } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

// Cast only text that holds a UUID, so a target such as "settings" never fails
// the cast, and the joins look names up by primary key.
const actorUuid = sql`case when a.actor ~* ${`^user:${UUID_PATTERN}$`} then substr(a.actor, 6)::uuid end`;
const targetUuid = sql`case when a.target ~* ${`^${UUID_PATTERN}$`} then a.target::uuid end`;

/**
 * Audit rows matching the Audit tab's filter, newest first, keyset paged by id
 * (SPEC.md sections 24.11 and 26). Rows name workspaces and users by bare id
 * as the target, and users as `user:<id>` when they are the actor; both are
 * resolved to display names, a workspace target to its owner's name. `user`
 * matches rows the person made, rows about their account and rows about the
 * workspace they own.
 */
export async function auditRows(
	db: Kysely<Database>,
	filter: AuditExportRequest,
	before: number | undefined,
	limit: number,
): Promise<AuditEvent[]> {
	let select = db
		.selectFrom("audit_events as a")
		.leftJoin("users as u", (join) => join.on(sql`u.id`, "=", actorUuid))
		.leftJoin("users as tu", (join) => join.on(sql`tu.id`, "=", targetUuid))
		.leftJoin("workspaces as tw", (join) => join.on(sql`tw.id`, "=", targetUuid))
		.leftJoin("users as owner", "owner.id", "tw.owner_user_id")
		.select([
			"a.id",
			"a.at",
			"a.actor",
			"a.action",
			"a.target",
			"a.result",
			"a.metadata",
			"a.via",
			"a.api_key_id",
			"u.display_name as actor_name",
			sql<string | null>`coalesce(tu.display_name, owner.display_name)`.as(
				"target_name",
			),
		])
		.orderBy("a.id", "desc")
		.limit(limit);
	if (filter.workspace) select = select.where("a.target", "=", filter.workspace);
	if (filter.user) {
		const user = filter.user;
		select = select.where((eb) =>
			eb.or([
				eb("a.target", "=", user),
				eb("a.actor", "=", `user:${user}`),
				eb(
					"a.target",
					"in",
					eb
						.selectFrom("workspaces")
						.select(sql<string>`id::text`.as("id"))
						.where("owner_user_id", "=", user),
				),
			]),
		);
	}
	if (filter.action) {
		select = select.where(sql<boolean>`starts_with(a.action, ${filter.action})`);
	}
	if (before !== undefined) select = select.where("a.id", "<", before);

	const rows = await select.execute();
	return rows.map((row) => ({
		id: Number(row.id),
		at: new Date(row.at).toISOString(),
		actor: row.actor,
		actorName: row.actor_name ?? null,
		action: row.action,
		target: row.target,
		targetName: row.target_name ?? null,
		result: row.result,
		metadata: row.metadata,
		via: row.via,
		apiKeyId: row.api_key_id,
	}));
}
