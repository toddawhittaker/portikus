import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0090_alert_kept_forwarded.js";

/**
 * The worker's mark of the newest kept alert it sent (SPEC.md section 20.3)
 * starts at the upgrade, so no kept alert from before it is sent again.
 */

dbDescribe("migration 0090_alert_kept_forwarded", () => {
	let t: TestDb;
	const up = () => stepUp(t.db as unknown as Kysely<unknown>);
	const down = () => stepDown(t.db as unknown as Kysely<unknown>);

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	async function mark(): Promise<Date> {
		const row = await t.db
			.selectFrom("settings")
			.select("alert_kept_forwarded_at")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		return row.alert_kept_forwarded_at;
	}

	test("a settings row from before the migration gets the upgrade's time", async () => {
		await down();
		const before = Date.now();
		try {
			await t.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 30 })
				.execute();
		} finally {
			await up();
		}
		// The database clock may trail this process's by a little.
		expect((await mark()).getTime()).toBeGreaterThan(before - 5_000);
	});

	test("a new row starts at its insert, and the worker can move it", async () => {
		await t.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 30 })
			.execute();
		expect(await mark()).toBeInstanceOf(Date);
		await t.db
			.updateTable("settings")
			.set({ alert_kept_forwarded_at: "2026-12-09T12:00:00.123456Z" })
			.execute();
		const { rows } = await sql<{ at: string }>`
			select to_char(alert_kept_forwarded_at at time zone 'UTC', 'HH24:MI:SS.US') as at
			from settings`.execute(t.db);
		expect(rows[0]?.at).toBe("12:00:00.123456");
	});

	test("rolling back removes the column", async () => {
		await down();
		try {
			await t.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 30 })
				.execute();
			const row = await t.db
				.selectFrom("settings")
				.selectAll()
				.where("id", "=", 1)
				.executeTakeFirstOrThrow();
			expect(row).not.toHaveProperty("alert_kept_forwarded_at");
		} finally {
			await up();
		}
	});
});
