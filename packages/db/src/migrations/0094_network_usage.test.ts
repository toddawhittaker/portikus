import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0094_network_usage.js";

/**
 * SPEC.md 19.4: a cap set before upload and download were separate keeps the
 * same value each way, so no capped workspace changes at the upgrade. The
 * site's limits start at the values the Incus profile had, and the network
 * guard's throttle rates must stay below their thresholds (ADR 0089).
 */

dbDescribe("migration 0094_network_usage", () => {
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

	async function workspace(label: string, limits: object | null): Promise<void> {
		const owner = await insertTestUser(t.db);
		const json = limits === null ? null : JSON.stringify(limits);
		await t.db
			.insertInto("workspaces")
			.values({
				owner_user_id: owner,
				label,
				state: "stopped",
				desired_state: "stopped",
				incus_instance_name: `ws-${label}`,
				limits_config: json,
				limits_applied: json,
			})
			.execute();
	}

	async function limits() {
		return t.db
			.selectFrom("workspaces")
			.select(["label", "limits_config", "limits_applied"])
			.orderBy("label")
			.execute();
	}

	test("a single cap becomes the same cap each way; other limits are kept", async () => {
		await down();
		try {
			await workspace("capped", { cpu: 4, networkMbit: 20 });
			await workspace("memory", { memoryMiB: 2048 });
			await workspace("plain", null);
		} finally {
			await up();
		}
		const capped = { cpu: 4, networkUpMbit: 20, networkDownMbit: 20 };
		expect(await limits()).toEqual([
			{ label: "capped", limits_config: capped, limits_applied: capped },
			{
				label: "memory",
				limits_config: { memoryMiB: 2048 },
				limits_applied: { memoryMiB: 2048 },
			},
			{ label: "plain", limits_config: null, limits_applied: null },
		]);
	});

	test("rolling back keeps the download cap as the single one", async () => {
		await workspace("split", { networkUpMbit: 5, networkDownMbit: 50 });
		await workspace("up-only", { networkUpMbit: 5 });
		await down();
		try {
			const rows = await limits();
			expect(rows.map((r) => r.limits_config)).toEqual([
				{ networkMbit: 50 },
				{ networkMbit: 5 },
			]);
		} finally {
			await up();
		}
	});

	test("the site's limits and guard values start at their defaults", async () => {
		const row = await t.db
			.selectFrom("settings")
			.select([
				"workspace_cpu",
				"workspace_memory_mib",
				"workspace_processes",
				"workspace_network_up_mbit",
				"workspace_network_down_mbit",
				"workspace_home_gib",
				"workspace_docker_gib",
				"network_guard_enabled",
				"network_guard_window_minutes",
				"network_guard_up_threshold_mbit",
				"network_guard_down_threshold_mbit",
				"network_throttle_up_mbit",
				"network_throttle_down_mbit",
				"network_guard_lift_minutes",
			])
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row).toEqual({
			workspace_cpu: 2,
			workspace_memory_mib: 4096,
			workspace_processes: 2000,
			workspace_network_up_mbit: 10,
			workspace_network_down_mbit: 200,
			workspace_home_gib: 25,
			workspace_docker_gib: 20,
			network_guard_enabled: true,
			network_guard_window_minutes: 15,
			network_guard_up_threshold_mbit: 5,
			network_guard_down_threshold_mbit: 100,
			network_throttle_up_mbit: 2,
			network_throttle_down_mbit: 10,
			network_guard_lift_minutes: 15,
		});
	});

	test("out-of-range values and a throttle rate at its threshold are refused", async () => {
		for (const bad of [
			sql`workspace_cpu = 0`,
			sql`workspace_cpu = 65`,
			sql`workspace_memory_mib = 511`,
			sql`workspace_processes = 32769`,
			sql`workspace_network_up_mbit = 10001`,
			sql`workspace_network_down_mbit = 0`,
			sql`workspace_home_gib = 1025`,
			sql`workspace_docker_gib = 0`,
			sql`network_guard_window_minutes = 4`,
			sql`network_guard_lift_minutes = 121`,
			sql`network_throttle_up_mbit = 5`,
			sql`network_throttle_down_mbit = 100`,
		]) {
			await expect(
				sql`update settings set ${bad} where id = 1`.execute(t.db),
			).rejects.toThrow(/check constraint/);
		}
	});

	test("samples and workspaces gain their new columns, and rolling back drops them", async () => {
		const columns = async (table: string) =>
			(await t.db.introspection.getTables())
				.find((x) => x.name === table)
				?.columns.map((c) => c.name) ?? [];
		expect(await columns("workspace_usage_samples")).toEqual(
			expect.arrayContaining(["rx_bytes", "tx_bytes"]),
		);
		expect(await columns("workspaces")).toContain("network_throttle");
		await down();
		try {
			expect(await columns("workspace_usage_samples")).not.toContain("rx_bytes");
			expect(await columns("workspaces")).not.toContain("network_throttle");
			expect(await columns("settings")).not.toContain("workspace_cpu");
		} finally {
			await up();
		}
	});
});
