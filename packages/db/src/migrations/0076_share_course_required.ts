import { type Kysely, sql } from "kysely";

/**
 * An open share must name its course (SPEC.md section 5.2): only that
 * course's instructors may open it. A share opened without one before the
 * share routes set the course is ended first, as 0074 ended shares whose
 * owner had no course. Going down drops the check; ended shares stay ended.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`update project_shares set ended_at = now()
		where course_id is null and ended_at is null`.execute(db);
	await sql`alter table project_shares
		add constraint project_shares_open_has_course
		check (course_id is not null or ended_at is not null)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table project_shares
		drop constraint project_shares_open_has_course`.execute(db);
}
