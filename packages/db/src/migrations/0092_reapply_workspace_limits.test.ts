import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0092_reapply_workspace_limits.js";

/**
 * SPEC.md 24.4 and 19.4: a bandwidth cap's own eth0 copied from an
 * older profile lacks IPv6 filtering, and the start check refuses it. The
 * upgrade clears every recorded apply, so the worker's next limits sweep
 * writes each workspace's limits again from the current profile.
 */

dbDescribe("migration 0092_reapply_workspace_limits", () => {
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

	async function workspace(label: string, limits: string | null): Promise<void> {
		const owner = await insertTestUser(t.db);
		await t.db
			.insertInto("workspaces")
			.values({
				owner_user_id: owner,
				label,
				state: "stopped",
				desired_state: "stopped",
				image_version: "abc123",
				incus_instance_name: `ws-${label}`,
				limits_config: limits,
				limits_applied: limits,
			})
			.execute();
	}

	test("every workspace with limits is applied again; one without is left alone", async () => {
		await workspace("capped", JSON.stringify({ networkMbit: 20 }));
		await workspace("memory", JSON.stringify({ memoryMiB: 2048 }));
		await workspace("plain", null);
		await up();
		const rows = await t.db
			.selectFrom("workspaces")
			.select(["label", "limits_config", "limits_applied"])
			.orderBy("label")
			.execute();
		expect(rows).toEqual([
			{ label: "capped", limits_config: { networkMbit: 20 }, limits_applied: null },
			{ label: "memory", limits_config: { memoryMiB: 2048 }, limits_applied: null },
			{ label: "plain", limits_config: null, limits_applied: null },
		]);
	});

	test("rolling back changes nothing", async () => {
		await workspace("capped", JSON.stringify({ networkMbit: 20 }));
		await down();
		const row = await t.db
			.selectFrom("workspaces")
			.select("limits_applied")
			.executeTakeFirstOrThrow();
		expect(row.limits_applied).toEqual({ networkMbit: 20 });
	});
});
