import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0084_incident_settings.js";

/** Both incident switches start off, so an upgrade changes nothing (SPEC.md sections 5.1 and 24.11). */

dbDescribe("migration 0084_incident_settings", () => {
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

	async function flags() {
		return t.db
			.selectFrom("settings")
			.select(["audit_retention_hold", "staff_only"])
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
	}

	test("a settings row from before the migration has both switches off", async () => {
		await down();
		try {
			await t.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 30 })
				.execute();
		} finally {
			await up();
		}
		expect(await flags()).toEqual({ audit_retention_hold: false, staff_only: false });
	});

	test("each switch is stored on its own", async () => {
		await t.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 30, staff_only: true })
			.execute();
		expect(await flags()).toEqual({ audit_retention_hold: false, staff_only: true });
		await t.db.updateTable("settings").set({ audit_retention_hold: true }).execute();
		expect(await flags()).toEqual({ audit_retention_hold: true, staff_only: true });
	});

	test("rolling back removes both columns", async () => {
		await down();
		try {
			const row = await t.db
				.selectFrom("settings")
				.selectAll()
				.where("id", "=", 1)
				.executeTakeFirst();
			expect(row === undefined || !("staff_only" in row)).toBe(true);
			expect(row === undefined || !("audit_retention_hold" in row)).toBe(true);
		} finally {
			await up();
		}
	});
});
