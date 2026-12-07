import { type Kysely, sql } from "kysely";

/**
 * Student data retention (SPEC.md sections 24.9 and 25.10): the months a
 * student's data is kept after their last course closes or they leave it,
 * an administrator's hold on one account, and when the 30-day warning was
 * emailed. Every existing student starts unwarned, so an upgrade deletes
 * nobody until 30 days after their first warning.
 *
 * The worker's database role may not read course memberships or write
 * users (worker-grants.sql), so it selects, warns and deletes only through
 * these functions. Each runs as the tables' owner and checks the rule
 * itself, so a worker that passes the wrong id still deletes no one early.
 * They read the clock from the database, never from the caller.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		alter table settings
			add column student_retention_months integer not null default 24
				check (student_retention_months between 1 and 120)
	`.execute(db);
	await sql`
		alter table users
			add column retention_hold boolean not null default false,
			add column retention_warned_at timestamptz null
	`.execute(db);

	// One row per student the rule can reach: a student-role account with an
	// LMS membership or removal, no hold, no instructor membership and no
	// membership in an open course. The clock starts at the latest close of
	// their courses or the latest removal from one; the due date is the clock
	// plus the setting. A warning counts only when it was given after the
	// clock started and no more than 30 days before the current due date, so
	// a raised setting voids it and a fresh one goes out before the new date.
	// The student is deletable once a counted warning is 30 days old and they
	// are still past due. `delete_on` is the date a warning sent now promises.
	await sql`
		create function public.retention_students()
		returns table (
			user_id uuid,
			email text,
			delete_on timestamptz,
			needs_warning boolean,
			deletable boolean
		)
		language sql stable security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
			with dated as (
				select u.id, u.email, u.retention_warned_at, c.clock_start,
					c.clock_start + make_interval(months => s.student_retention_months) as due_at
				from public.users u
				cross join public.settings s
				cross join lateral (
					select greatest(
						(select max(x.closed_at) from public.lti_memberships m
							join public.lti_contexts x on x.id = m.context_id
							where m.user_id = u.id),
						(select max(r.removed_at) from public.lti_membership_removals r
							where r.user_id = u.id)
					) as clock_start
				) c
				where s.id = 1
					and u.role = 'student'
					and not u.retention_hold
					and c.clock_start is not null
					and not exists (
						select 1 from public.lti_memberships m
						join public.lti_contexts x on x.id = m.context_id
						where m.user_id = u.id
							and (x.closed_at is null or m.role <> 'student')
					)
			), reach as (
				select id, email, due_at,
					case when retention_warned_at
							>= greatest(clock_start, due_at - interval '30 days')
						then retention_warned_at end as warned_at
				from dated
			)
			select id, email, greatest(due_at, now() + interval '30 days'),
				warned_at is null and due_at <= now() + interval '30 days',
				coalesce(warned_at <= now() - interval '30 days' and due_at <= now(), false)
			from reach
		$$
	`.execute(db);

	await sql`
		create function public.retention_deletable(p_user uuid)
		returns boolean
		language sql stable security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
			select exists (
				select 1 from public.retention_students() r
				where r.user_id = p_user and r.deletable
			)
		$$
	`.execute(db);

	// Joining an open course takes a student out of the rule; a later
	// deletion needs a fresh warning.
	await sql`
		create function public.retention_clear_warnings()
		returns integer
		language plpgsql security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
		declare
			cleared integer;
		begin
			update public.users u set retention_warned_at = null
			where u.retention_warned_at is not null
				and exists (
					select 1 from public.lti_memberships m
					join public.lti_contexts x on x.id = m.context_id
					where m.user_id = u.id and x.closed_at is null
				);
			get diagnostics cleared = row_count;
			return cleared;
		end;
		$$
	`.execute(db);

	// Called only after the mail server accepted the warning email; sets the
	// time to now, and only for a student due within 30 days with no valid
	// warning yet.
	await sql`
		create function public.retention_record_warning(p_user uuid)
		returns boolean
		language plpgsql security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
		begin
			update public.users u set retention_warned_at = now()
			from public.retention_students() r
			where u.id = p_user and r.user_id = p_user and r.needs_warning;
			return found;
		end;
		$$
	`.execute(db);

	// Locks the account, and the settings row against a change of the
	// period, for the caller's transaction, so no course launch, hold or
	// setting change lands between the workspace's removal and the rows'
	// deletion.
	await sql`
		create function public.retention_claim_student(p_user uuid)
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

	// Deletes the account and everything that names it in one transaction,
	// and writes one audit row with the user id only (SPEC.md section 25.10).
	// Most rows go by their foreign keys' cascade; these three do not.
	await sql`
		create function public.retention_delete_student(p_user uuid)
		returns boolean
		language plpgsql security definer
		set search_path = pg_catalog, public, pg_temp
		as $$
		begin
			perform 1 from public.users where id = p_user for update;
			if not public.retention_deletable(p_user) then
				return false;
			end if;
			delete from public.workspaces where owner_user_id = p_user;
			delete from public.ai_usage_days where user_id = p_user;
			delete from public.account_invitations where claimed_by = p_user;
			delete from public.users where id = p_user;
			insert into public.audit_events (actor, target, action, result)
				values ('worker', p_user::text, 'account.retention_delete', 'ok');
			return true;
		end;
		$$
	`.execute(db);

	for (const fn of FUNCTIONS) {
		await sql.raw(`revoke all on function public.${fn} from public`).execute(db);
	}
}

const FUNCTIONS = [
	"retention_students()",
	"retention_deletable(uuid)",
	"retention_clear_warnings()",
	"retention_record_warning(uuid)",
	"retention_claim_student(uuid)",
	"retention_delete_student(uuid)",
];

export async function down(db: Kysely<unknown>): Promise<void> {
	for (const fn of [...FUNCTIONS].reverse()) {
		await sql.raw(`drop function if exists public.${fn}`).execute(db);
	}
	await sql`
		alter table users drop column retention_warned_at, drop column retention_hold
	`.execute(db);
	await sql`alter table settings drop column student_retention_months`.execute(db);
}
