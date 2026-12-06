import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestUser,
	type TestDb,
} from "../testing.js";
import { down, up } from "./0076_share_course_required.js";

/** An open share names its course; an ended one need not (SPEC.md section 5.2). */

dbDescribe("migration 0076_share_course_required", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function project(): Promise<string> {
		const userId = await insertTestUser(t.db);
		const ws = await t.db
			.insertInto("workspaces")
			.values({
				label: `ws-${userId.slice(0, 8)}`,
				owner_user_id: userId,
				state: "running",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const row = await t.db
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
		return row.id;
	}

	function share(
		projectId: string,
		courseId: string | null,
		endedAt: string | null = null,
	) {
		return t.db
			.insertInto("project_shares")
			.values({
				project_id: projectId,
				course_id: courseId,
				ends_at: new Date(Date.now() + 86_400_000).toISOString(),
				ended_at: endedAt,
			})
			.returning("id")
			.executeTakeFirstOrThrow();
	}

	test("an open share without a course is refused; with a course, or ended, it is kept", async () => {
		await t.truncate();
		const course = await insertTestLtiMembership(t.db, await insertTestUser(t.db));
		await expect(share(await project(), null)).rejects.toThrow(
			/project_shares_open_has_course/,
		);
		await expect(share(await project(), course)).resolves.toBeDefined();
		await expect(
			share(await project(), null, new Date(Date.now() - 1000).toISOString()),
		).resolves.toBeDefined();
	});

	test("up ends an open share that has no course; down lets one in again", async () => {
		await t.truncate();
		await down(raw());
		const open = await share(await project(), null);

		await up(raw());
		const row = await t.db
			.selectFrom("project_shares")
			.select(["ended_at"])
			.where("id", "=", open.id)
			.executeTakeFirstOrThrow();
		expect(row.ended_at).toBeInstanceOf(Date);

		await down(raw());
		await expect(share(await project(), null)).resolves.toBeDefined();
		await t.truncate();
		await up(raw());
		const { rows } = await sql`select 1 from pg_constraint
			where conname = 'project_shares_open_has_course'`.execute(t.db);
		expect(rows).toHaveLength(1);
	});
});
