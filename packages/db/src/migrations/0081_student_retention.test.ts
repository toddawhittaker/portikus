import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down, up } from "./0081_student_retention.js";

/**
 * Student data retention (SPEC.md section 25.10): every existing student
 * starts unwarned and unheld, so an upgrade deletes nobody until 30 days
 * after their first warning; the period defaults to 24 months.
 */

dbDescribe("migration 0081_student_retention", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function functions(): Promise<string[]> {
		const { rows } = await sql<{ proname: string }>`
			select proname from pg_proc where proname like 'retention\\_%' order by proname
		`.execute(t.db);
		return rows.map((row) => row.proname);
	}

	test("existing rows start unwarned and unheld at 24 months, and down removes it all", async () => {
		await t.truncate();
		await down(raw());
		expect(await functions()).toEqual([]);
		const user = await insertTestUser(t.db);
		await sql`insert into settings (id, shutdown_grace_seconds) values (1, 600)`.execute(
			raw(),
		);

		await up(raw());
		const { rows } = await sql<{
			retention_hold: boolean;
			retention_warned_at: Date | null;
		}>`select retention_hold, retention_warned_at from users where id = ${user}`.execute(
			raw(),
		);
		expect(rows).toEqual([{ retention_hold: false, retention_warned_at: null }]);
		const settings = await sql<{
			student_retention_months: number;
		}>`select student_retention_months from settings`.execute(raw());
		expect(settings.rows).toEqual([{ student_retention_months: 24 }]);
		expect(await functions()).toEqual([
			"retention_claim_student",
			"retention_clear_warnings",
			"retention_deletable",
			"retention_delete_student",
			"retention_record_warning",
			"retention_students",
		]);
	});

	test("the period stays between 1 and 120 months", async () => {
		await t.truncate();
		await sql`insert into settings (id, shutdown_grace_seconds) values (1, 600)`.execute(
			raw(),
		);
		for (const months of [0, 121]) {
			await expect(
				sql`update settings set student_retention_months = ${months}`.execute(raw()),
			).rejects.toThrow(/check constraint/);
		}
		await sql`update settings set student_retention_months = 120`.execute(raw());
	});

	test("no function is open to every role", async () => {
		const { rows } = await sql<{ proname: string }>`
			select proname from pg_proc
			where proname like 'retention\\_%'
				and has_function_privilege('public', oid, 'execute')
		`.execute(t.db);
		expect(rows).toEqual([]);
	});
});
