import { type Kysely, sql } from "kysely";

/**
 * The retention claim also locks the student's course rows (SPEC.md section
 * 24.9). Whether a student may be deleted depends on their courses being
 * closed, and reopening a course locks only that course's row, so a reopen
 * used to commit while the worker was removing the workspace. The final
 * check then kept the account rows after the home and recovery volumes were
 * gone. With a shared lock on each of the student's courses, a reopen waits
 * for the purge to commit, and the purge completes: the data was announced
 * for deletion at least 30 days earlier.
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
				for share;
			return public.retention_deletable(p_user);
		end;
		$$
	`.execute(db);
}

/** Back to the claim of migration 0081: settings and the account only. */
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
			return public.retention_deletable(p_user);
		end;
		$$
	`.execute(db);
}
