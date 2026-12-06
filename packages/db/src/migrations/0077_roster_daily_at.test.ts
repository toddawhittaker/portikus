import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestUser,
	type TestDb,
} from "../testing.js";
import { down, up } from "./0077_roster_daily_at.js";

/** The daily roster sync's own record of when it last tried a course (SPEC.md section 5.2). */

dbDescribe("migration 0077_roster_daily_at", () => {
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
			where table_name = 'lti_contexts' and column_name = 'roster_daily_at'
		`.execute(t.db);
		return rows;
	}

	test("existing courses have never been tried; going down removes the column", async () => {
		await t.truncate();
		await down(raw());
		expect(await column()).toEqual([]);
		const courseId = await insertTestLtiMembership(t.db, await insertTestUser(t.db));

		await up(raw());
		expect(await column()).toEqual([
			{ is_nullable: "YES", data_type: "timestamp with time zone" },
		]);
		const row = await t.db
			.selectFrom("lti_contexts")
			.select("roster_daily_at")
			.where("id", "=", courseId)
			.executeTakeFirstOrThrow();
		expect(row.roster_daily_at).toBeNull();

		await down(raw());
		expect(await column()).toEqual([]);
		await up(raw());
	});
});
