import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	createTestDb,
	dbDescribe,
	insertTestLtiMembership,
	insertTestUser,
	type TestDb,
} from "../testing.js";
import { down, up } from "./0075_course_close.js";

/** A course can be closed and a removed member stays removed (SPEC.md sections 5.2 and 7, #2415). */

dbDescribe("migration 0075_course_close", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function contextColumns() {
		const { rows } = await sql<{
			column_name: string;
			is_nullable: string;
			column_default: string | null;
			data_type: string;
		}>`
			select column_name, is_nullable, column_default, data_type
			from information_schema.columns
			where table_name = 'lti_contexts'
				and column_name in ('closed_at', 'closed_by', 'roster_failed_days')
			order by column_name
		`.execute(t.db);
		return rows;
	}

	async function removalsTable() {
		const { rows } = await sql<{ n: string }>`
			select count(*)::text as n from information_schema.tables
			where table_name = 'lti_membership_removals'
		`.execute(t.db);
		return rows[0]?.n;
	}

	test("existing courses stay open with no failed days; going down removes the columns and the table", async () => {
		await t.truncate();
		await down(raw());
		expect(await contextColumns()).toEqual([]);
		expect(await removalsTable()).toBe("0");
		const student = await insertTestUser(t.db);
		const courseId = await insertTestLtiMembership(t.db, student);

		await up(raw());
		expect(await contextColumns()).toEqual([
			{
				column_name: "closed_at",
				is_nullable: "YES",
				column_default: null,
				data_type: "timestamp with time zone",
			},
			{
				column_name: "closed_by",
				is_nullable: "YES",
				column_default: null,
				data_type: "uuid",
			},
			{
				column_name: "roster_failed_days",
				is_nullable: "NO",
				column_default: "0",
				data_type: "smallint",
			},
		]);
		expect(await removalsTable()).toBe("1");
		const course = await t.db
			.selectFrom("lti_contexts")
			.select(["closed_at", "closed_by", "roster_failed_days"])
			.where("id", "=", courseId)
			.executeTakeFirstOrThrow();
		expect(course).toEqual({ closed_at: null, closed_by: null, roster_failed_days: 0 });

		await down(raw());
		expect(await contextColumns()).toEqual([]);
		expect(await removalsTable()).toBe("0");
		await up(raw());
	});

	test("the removal mark is one row per member and course, and follows the course and the member out", async () => {
		await t.truncate();
		const instructor = await insertTestUser(t.db);
		const student = await insertTestUser(t.db);
		const courseId = await insertTestLtiMembership(t.db, student);
		await t.db
			.updateTable("lti_contexts")
			.set({
				closed_at: new Date().toISOString(),
				closed_by: instructor,
				roster_failed_days: 2,
			})
			.where("id", "=", courseId)
			.execute();
		await t.db
			.insertInto("lti_membership_removals")
			.values({ context_id: courseId, user_id: student, removed_by: instructor })
			.execute();
		await expect(
			t.db
				.insertInto("lti_membership_removals")
				.values({ context_id: courseId, user_id: student })
				.execute(),
		).rejects.toThrow(/lti_membership_removals_pkey|duplicate key/);

		// The remover leaving does not erase the mark.
		await t.db.deleteFrom("users").where("id", "=", instructor).execute();
		const course = await t.db
			.selectFrom("lti_contexts")
			.select("closed_by")
			.where("id", "=", courseId)
			.executeTakeFirstOrThrow();
		expect(course.closed_by).toBeNull();
		const mark = await t.db
			.selectFrom("lti_membership_removals")
			.select(["user_id", "removed_by"])
			.executeTakeFirstOrThrow();
		expect(mark).toEqual({ user_id: student, removed_by: null });

		await t.db.deleteFrom("users").where("id", "=", student).execute();
		expect(
			await t.db.selectFrom("lti_membership_removals").selectAll().execute(),
		).toEqual([]);

		const other = await insertTestUser(t.db);
		await t.db
			.insertInto("lti_membership_removals")
			.values({ context_id: courseId, user_id: other })
			.execute();
		await t.db.deleteFrom("lti_contexts").where("id", "=", courseId).execute();
		expect(
			await t.db.selectFrom("lti_membership_removals").selectAll().execute(),
		).toEqual([]);
	});
});
