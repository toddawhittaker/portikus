import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0093_workspace_errored_at.js";

/**
 * Start retries wait from when a workspace went into error (SPEC.md section
 * 6.3). A workspace already in error at the upgrade takes its last update
 * time; any other has none.
 */

dbDescribe("migration 0093_workspace_errored_at", () => {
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

	test("a workspace in error takes its update time; others stay unset", async () => {
		const owner = await insertTestUser(t.db);
		const other = await insertTestUser(t.db);
		const updatedAt = "2026-12-01T10:00:00.000Z";
		await down();
		try {
			await t.db
				.insertInto("workspaces")
				.values([
					{
						label: "errored",
						owner_user_id: owner,
						state: "error",
						updated_at: updatedAt,
					},
					{
						label: "running",
						owner_user_id: other,
						state: "running",
						updated_at: updatedAt,
					},
				])
				.execute();
		} finally {
			await up();
		}
		const rows = await t.db
			.selectFrom("workspaces")
			.select(["label", "errored_at"])
			.orderBy("label")
			.execute();
		expect(rows.map((r) => [r.label, r.errored_at?.toISOString() ?? null])).toEqual([
			["errored", updatedAt],
			["running", null],
		]);
	});

	test("rolling back removes the column", async () => {
		await down();
		try {
			const columns = await t.db.introspection.getTables();
			const workspaces = columns.find((table) => table.name === "workspaces");
			expect(workspaces?.columns.map((c) => c.name)).not.toContain("errored_at");
		} finally {
			await up();
		}
	});
});
