import { type Kysely, sql } from "kysely";

/**
 * The retention claim key-share-locks the student's course rows instead of
 * share-locking them (SPEC.md section 24.9). A share lock also blocked a
 * launch's course upsert, which updates only non-key columns, for as long as
 * the purge ran, up to several minutes. A key-share lock lets that upsert
 * through and still conflicts with the row lock a course reopen and a
 * membership removal take, so the race migration 0086 closed stays closed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		create or replace function public.retention_claim_student(p_user uuid)
		returns boolean
		language plpgsql security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
		begin
			perform 1 from public.settings where id = 1 for share;
			perform 1 from public.users where id = p_user for update;
			perform 1 from public.lti_contexts
				where id in (
					select m.context_id from public.lti_memberships m where m.user_id = p_user
				)
				order by id
				for key share;
			return public.retention_deletable(p_user);
		end;
		$$
	`.execute(db);
}

/** Back to the claim of migration 0086: a share lock on the course rows. */
export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`
		create or replace function public.retention_claim_student(p_user uuid)
		returns boolean
		language plpgsql security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
		begin
			perform 1 from public.settings where id = 1 for share;
			perform 1 from public.users where id = p_user for update;
			perform 1 from public.lti_contexts
				where id in (
					select m.context_id from public.lti_memberships m where m.user_id = p_user
				)
				order by id
				for share;
			return public.retention_deletable(p_user);
		end;
		$$
	`.execute(db);
}
