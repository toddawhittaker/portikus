import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0096_profile_network_caps.js";

/**
 * SPEC.md sections 23.6 and 24.4: the worker keeps the profile eth0 caps it
 * last saw, so a restart is not mistaken for a profile change (ADR 0089).
 */

dbDescribe("migration 0096_profile_network_caps", () => {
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
		await sql`insert into settings (id, shutdown_grace_seconds) values (1, 600)`.execute(
			t.db,
		);
	});

	const columnType = async () => {
		const { rows } = await sql<{ data_type: string; is_nullable: string }>`
			select data_type, is_nullable from information_schema.columns
			where table_name = 'settings' and column_name = 'profile_network_caps'`.execute(
			t.db,
		);
		return rows[0];
	};

	test("an existing settings row starts with no caps stored, so the first tick resends once", async () => {
		expect(await columnType()).toEqual({ data_type: "jsonb", is_nullable: "YES" });
		const row = await t.db
			.selectFrom("settings")
			.select("profile_network_caps")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.profile_network_caps).toBeNull();
	});

	test("it keeps the up and down caps it is given", async () => {
		await t.db
			.updateTable("settings")
			.set({ profile_network_caps: JSON.stringify({ up: "10Mbit", down: null }) })
			.execute();
		const row = await t.db
			.selectFrom("settings")
			.select("profile_network_caps")
			.executeTakeFirstOrThrow();
		expect(row.profile_network_caps).toEqual({ up: "10Mbit", down: null });
	});

	test("rolling back drops the column and running it again adds it", async () => {
		await down();
		try {
			expect(await columnType()).toBeUndefined();
		} finally {
			await up();
		}
		expect(await columnType()).toEqual({ data_type: "jsonb", is_nullable: "YES" });
	});
});
