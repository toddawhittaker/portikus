import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0091_kept_alert_forwarded_mark.js";

/**
 * Each kept administrator alert carries its own mark of having been sent
 * off the site (SPEC.md section 20.3). Kept rows from before the upgrade
 * count as sent, so none of them is sent again; new kept rows start unsent.
 */

dbDescribe("migration 0091_kept_alert_forwarded_mark", () => {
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

	async function marks(): Promise<Record<string, boolean>> {
		const rows = await t.db
			.selectFrom("notifications")
			.select(["title", "forwarded_to_operator_at"])
			.execute();
		return Object.fromEntries(
			rows.map((r) => [r.title, r.forwarded_to_operator_at !== null]),
		);
	}

	test("kept rows from before the migration count as sent; others and new kept rows do not", async () => {
		const admin = await insertTestUser(t.db, { role: "administrator" });
		await down();
		try {
			await t.db
				.insertInto("notifications")
				.values([
					{ user_id: admin, tone: "danger", title: "old kept", body: "", kept: true },
					{ user_id: admin, tone: "danger", title: "old plain", body: "" },
				])
				.execute();
		} finally {
			await up();
		}
		await t.db
			.insertInto("notifications")
			.values({
				user_id: admin,
				tone: "danger",
				title: "new kept",
				body: "",
				kept: true,
			})
			.execute();
		expect(await marks()).toEqual({
			"old kept": true,
			"old plain": false,
			"new kept": false,
		});
	});

	test("rolling back removes the column", async () => {
		const admin = await insertTestUser(t.db, { role: "administrator" });
		await down();
		try {
			await t.db
				.insertInto("notifications")
				.values({ user_id: admin, tone: "danger", title: "t", body: "" })
				.execute();
			const row = await t.db
				.selectFrom("notifications")
				.selectAll()
				.executeTakeFirstOrThrow();
			expect(row).not.toHaveProperty("forwarded_to_operator_at");
		} finally {
			await up();
		}
	});
});
