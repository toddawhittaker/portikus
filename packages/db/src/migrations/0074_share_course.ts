import { type Kysely, sql } from "kysely";

/**
 * A project share belongs to one course, the one whose instructors may see
 * it (SPEC.md section 5.2, issue #2467). An open share must name its course.
 *
 * Backfill: an existing share takes the course of its owner's membership with
 * the newest `last_launch_at` (a tie goes to the lowest course id). The owner
 * is the workspace owner, and the lookup also counts memberships held by a
 * course account linked to that owner (ADR 0026, SPEC.md section 5.2), so a
 * student who signs in through the school account is matched. An open share
 * whose owner has no membership at all is ended: nobody could see it anyway.
 * Going down drops the column; shares this migration ended stay ended.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table project_shares
		add column course_id uuid null references lti_contexts(id) on delete cascade`.execute(
		db,
	);
	await sql`update project_shares s set course_id = (
		select m.context_id
		from projects p
		join workspaces w on w.id = p.workspace_id
		join lti_memberships m on m.user_id = w.owner_user_id
			or m.user_id in (select l.course_user_id from account_links l where l.user_id = w.owner_user_id)
		where p.id = s.project_id
		order by m.last_launch_at desc, m.context_id
		limit 1
	)`.execute(db);
	await sql`update project_shares set ended_at = now()
		where course_id is null and ended_at is null`.execute(db);
	await sql`alter table project_shares add constraint project_shares_open_has_course
		check (course_id is not null or ended_at is not null)`.execute(db);
	await sql`create index project_shares_open_course
		on project_shares (course_id)
		where ended_at is null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop index project_shares_open_course`.execute(db);
	await sql`alter table project_shares drop constraint project_shares_open_has_course`.execute(
		db,
	);
	await sql`alter table project_shares drop column course_id`.execute(db);
}
