import { type Kysely, sql } from "kysely";

/**
 * When a workspace's network throttle was last lifted in one direction, for
 * the worker's network guard (SPEC.md sections 24.9 and 23.6, ADR 0089).
 *
 * The worker's database role may read only `action`, `result` and `at` of
 * `audit_events`, so the guard cannot filter on `target` and `metadata`
 * itself. This function does it as the table's owner and returns only a time.
 * A lift that names directions lifted only those; one that names none (an
 * administrator's, a stop) lifted both. `worker-grants.sql` grants `EXECUTE`
 * to the worker role, as it does for the retention functions of 0081.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		create function public.last_network_lift_at(p_workspace uuid, p_direction text)
		returns timestamptz
		language sql stable security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
			select a.at from public.audit_events a
			where a.target = p_workspace::text
				and a.action = 'workspace.network_throttle_lifted'
				and (a.metadata->'directions' is null
					or a.metadata->'directions' @> pg_catalog.to_jsonb(p_direction))
			order by a.id desc
			limit 1
		$$
	`.execute(db);
	await sql`
		revoke all on function public.last_network_lift_at(uuid, text) from public
	`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop function if exists public.last_network_lift_at(uuid, text)`.execute(
		db,
	);
}
