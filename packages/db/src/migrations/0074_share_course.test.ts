import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
	type TestDb,
} from "../testing.js";
import { down, up } from "./0074_share_course.js";

/** A share belongs to the course of its owner's newest launch; with none it ends (SPEC.md section 5.2, #2467). */

dbDescribe("migration 0074_share_course", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function ownerWithOpenShare(
		userId: string,
		courseId: string | null = null,
	): Promise<string> {
		const ws = await t.db
			.insertInto("workspaces")
			.values({
				label: `ws-${Math.random().toString(36).slice(2, 10)}`,
				owner_user_id: userId,
				state: "running",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const project = await t.db
			.insertInto("projects")
			.values({
				workspace_id: ws.id,
				slug: "demo",
				name: "Demo",
				path: "/home/student/projects/demo",
				source: "new",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		return addShare(project.id, null, courseId);
	}

	async function addShare(
		projectId: string,
		endedAt: string | null = null,
		courseId: string | null = null,
	): Promise<string> {
		const row = await t.db
			.insertInto("project_shares")
			.values({
				project_id: projectId,
				ends_at: new Date(Date.now() + 86_400_000).toISOString(),
				ended_at: endedAt,
				// Only named once the column exists; before the migration there is none.
				...(courseId === null ? {} : { course_id: courseId }),
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		return row.id;
	}

	async function launchedAt(courseId: string, userId: string, at: string) {
		await sql`update lti_memberships set last_launch_at = ${at}
			where context_id = ${courseId} and user_id = ${userId}`.execute(t.db);
	}

	async function share(id: string) {
		return t.db
			.selectFrom("project_shares")
			.select(["course_id", "ended_at"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
	}

	async function shareColumn() {
		const { rows } = await sql<{ is_nullable: string }>`
			select is_nullable from information_schema.columns
			where table_name = 'project_shares' and column_name = 'course_id'
		`.execute(t.db);
		return rows;
	}

	test("a student in one course: the share takes that course and stays open", async () => {
		await t.truncate();
		await down(raw());
		expect(await shareColumn()).toEqual([]);
		const student = await insertTestUser(t.db);
		const course = await insertTestLtiMembership(t.db, student);
		const id = await ownerWithOpenShare(student);

		await up(raw());
		expect(await shareColumn()).toEqual([{ is_nullable: "YES" }]);
		expect(await share(id)).toEqual({ course_id: course, ended_at: null });
	});

	test("a student in two courses: the course of the newest launch wins, whichever id sorts first", async () => {
		await t.truncate();
		await down(raw());
		const student = await insertTestUser(t.db);
		const older = await insertTestLtiMembership(t.db, student, { contextId: "older" });
		const newer = await insertTestLtiMembership(t.db, student, { contextId: "newer" });
		await launchedAt(older, student, "2026-11-01T10:00:00Z");
		await launchedAt(newer, student, "2026-12-01T10:00:00Z");
		const id = await ownerWithOpenShare(student);

		await up(raw());
		expect(await share(id)).toEqual({ course_id: newer, ended_at: null });
	});

	test("a tie on the launch time goes to the lowest course id", async () => {
		await t.truncate();
		await down(raw());
		const student = await insertTestUser(t.db);
		const a = await insertTestLtiMembership(t.db, student, { contextId: "a" });
		const b = await insertTestLtiMembership(t.db, student, { contextId: "b" });
		await launchedAt(a, student, "2026-12-01T10:00:00Z");
		await launchedAt(b, student, "2026-12-01T10:00:00Z");
		const id = await ownerWithOpenShare(student);

		await up(raw());
		expect((await share(id)).course_id).toBe([a, b].sort()[0]);
	});

	test("an SSO owner whose membership sits on the linked course account takes that course", async () => {
		await t.truncate();
		await down(raw());
		const sso = await insertTestUser(t.db);
		const courseAccount = await insertTestLtiUser(t.db);
		const course = await insertTestLtiMembership(t.db, courseAccount);
		await t.db
			.insertInto("account_links")
			.values({
				course_user_id: courseAccount,
				user_id: sso,
				platform_issuer: "https://lms.test.invalid",
				archived_at: null,
			})
			.execute();
		const id = await ownerWithOpenShare(sso);

		await up(raw());
		expect(await share(id)).toEqual({ course_id: course, ended_at: null });
	});

	test("no course: an open share is ended, an already ended share is left as it was, and a new open share must name a course", async () => {
		await t.truncate();
		await down(raw());
		const student = await insertTestUser(t.db);
		const open = await ownerWithOpenShare(student);
		const stoppedAt = "2026-11-20T09:00:00Z";
		const projectId = (
			await t.db
				.selectFrom("project_shares")
				.select("project_id")
				.where("id", "=", open)
				.executeTakeFirstOrThrow()
		).project_id;
		// An earlier share of the same project, stopped before this one began.
		const stopped = await addShare(projectId, stoppedAt);

		await up(raw());
		const ended = await share(open);
		expect(ended.course_id).toBeNull();
		expect(ended.ended_at).toBeInstanceOf(Date);
		expect(await share(stopped)).toEqual({
			course_id: null,
			ended_at: new Date(stoppedAt),
		});

		await expect(addShare(projectId)).rejects.toThrow(/project_shares_open_has_course/);
	});

	test("deleting the course removes its shares, and the index serves only open shares; down restores the old shape", async () => {
		await t.truncate();
		const student = await insertTestUser(t.db);
		const course = await insertTestLtiMembership(t.db, student);
		await ownerWithOpenShare(student, course);
		const { rows } = await sql<{ indexdef: string }>`
			select indexdef from pg_indexes where indexname = 'project_shares_open_course'
		`.execute(t.db);
		expect(rows[0]?.indexdef).toMatch(/\(course_id\) WHERE \(ended_at IS NULL\)/);

		await t.db.deleteFrom("lti_contexts").where("id", "=", course).execute();
		expect(await t.db.selectFrom("project_shares").selectAll().execute()).toEqual([]);

		await down(raw());
		expect(await shareColumn()).toEqual([]);
		const gone =
			await sql`select 1 from pg_indexes where indexname = 'project_shares_open_course'`.execute(
				t.db,
			);
		expect(gone.rows).toEqual([]);
		await up(raw());
	});
});
