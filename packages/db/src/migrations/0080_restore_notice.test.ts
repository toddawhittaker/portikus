import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down, up } from "./0080_restore_notice.js";

/**
 * The settings row holds the restore notice (SPEC.md 24.9). Every column
 * starts empty, so an upgrade raises no notice.
 */

dbDescribe("migration 0080_restore_notice", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function columns() {
		const { rows } = await sql<{ column_name: string }>`
			select column_name from information_schema.columns
			where table_name = 'settings' and column_name like 'restore%'
			order by column_name
		`.execute(t.db);
		return rows.map((row) => row.column_name);
	}

	test("adds empty notice columns to the settings row, and down removes them", async () => {
		await t.truncate();
		await t.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 60 })
			.execute();
		await down(raw());
		expect(await columns()).toEqual([]);
		await up(raw());
		expect(await columns()).toEqual([
			"restore_backup_date",
			"restore_dismissed_at",
			"restore_dismissed_by",
			"restore_id",
			"restored_at",
		]);
		const row = await t.db
			.selectFrom("settings")
			.select([
				"restore_id",
				"restore_backup_date",
				"restored_at",
				"restore_dismissed_at",
			])
			.executeTakeFirstOrThrow();
		expect(row).toEqual({
			restore_id: null,
			restore_backup_date: null,
			restored_at: null,
			restore_dismissed_at: null,
		});
	});
});
