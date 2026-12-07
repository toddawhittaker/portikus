import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down, up } from "./0079_project_missing_since.js";

/**
 * A project row records when its directory went missing (SPEC.md 7.6).
 * Existing rows start with no date, so retention deletes nothing on upgrade.
 */

dbDescribe("migration 0079_project_missing_since", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function column() {
		const { rows } = await sql<{ is_nullable: string; data_type: string }>`
			select is_nullable, data_type from information_schema.columns
			where table_name = 'projects' and column_name = 'missing_since'
		`.execute(t.db);
		return rows;
	}

	test("adds a nullable date that existing rows leave empty, and down removes it", async () => {
		await t.truncate();
		await down(raw());
		expect(await column()).toEqual([]);
		const user = await insertTestUser(t.db);
		const workspace = await t.db
			.insertInto("workspaces")
			.values({ label: "ws-0079", owner_user_id: user, state: "stopped" })
			.returning("id")
			.executeTakeFirstOrThrow();
		await sql`insert into projects (workspace_id, slug, name, path, source)
			values (${workspace.id}, 'old', 'Old', '/home/student/projects/old', 'discovered')`.execute(
			raw(),
		);

		await up(raw());
		expect(await column()).toEqual([
			{ is_nullable: "YES", data_type: "timestamp with time zone" },
		]);
		const rows = await t.db
			.selectFrom("projects")
			.select(["slug", "missing_since"])
			.execute();
		expect(rows).toEqual([{ slug: "old", missing_since: null }]);
	});
});
