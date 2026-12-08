import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0082_alert_incus.js";

/** The settings row remembers whether the newer-Incus alert is raised (SPEC.md section 24.4). */

dbDescribe("migration 0082_alert_incus", () => {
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

	async function flag() {
		return t.db
			.selectFrom("settings")
			.select("alert_incus_raised")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
	}

	test("a settings row from before the migration has the alert not raised", async () => {
		await down();
		try {
			await t.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 30 })
				.execute();
		} finally {
			await up();
		}
		expect(await flag()).toEqual({ alert_incus_raised: false });
	});

	test("the flag is stored", async () => {
		await t.db
			.insertInto("settings")
			.values({ id: 1, shutdown_grace_seconds: 30, alert_incus_raised: true })
			.execute();
		expect(await flag()).toEqual({ alert_incus_raised: true });
	});
});
