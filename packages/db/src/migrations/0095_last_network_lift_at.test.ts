import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0095_last_network_lift_at.js";

/**
 * SPEC.md sections 24.9 and 23.6: the worker's role cannot read `target` or
 * `metadata` of `audit_events`, so the network guard asks when a direction was
 * last lifted through a function that runs as the table's owner (ADR 0089).
 */

const WS = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

dbDescribe("migration 0095_last_network_lift_at", () => {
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

	async function lift(
		target: string,
		at: string,
		metadata: object | null,
		action = "workspace.network_throttle_lifted",
	): Promise<void> {
		await sql`insert into audit_events (actor, target, action, result, at, metadata)
			values ('worker', ${target}, ${action}, 'ok', ${at}, ${metadata === null ? null : JSON.stringify(metadata)})`.execute(
			t.db,
		);
	}

	async function lastLift(
		workspace: string,
		direction: string,
	): Promise<string | null> {
		const { rows } = await sql<{
			at: Date | null;
		}>`select public.last_network_lift_at(${workspace}::uuid, ${direction}) as at`.execute(
			t.db,
		);
		return rows[0]?.at?.toISOString() ?? null;
	}

	test("a lift naming a direction lifted only that one; one naming none lifted both", async () => {
		await lift(WS, "2026-12-01T10:00:00Z", { directions: ["up"] });
		expect(await lastLift(WS, "up")).toBe("2026-12-01T10:00:00.000Z");
		expect(await lastLift(WS, "down")).toBeNull();

		await lift(WS, "2026-12-01T11:00:00Z", { reason: "administrator" });
		expect(await lastLift(WS, "up")).toBe("2026-12-01T11:00:00.000Z");
		expect(await lastLift(WS, "down")).toBe("2026-12-01T11:00:00.000Z");

		await lift(WS, "2026-12-01T12:00:00Z", null);
		expect(await lastLift(WS, "down")).toBe("2026-12-01T12:00:00.000Z");
	});

	test("the latest row by id wins, and other workspaces and actions are ignored", async () => {
		await lift(WS, "2026-12-01T10:00:00Z", { directions: ["down"] });
		// A later row by id with an earlier time still wins: the order is the id's.
		await lift(WS, "2026-12-01T09:00:00Z", { directions: ["down", "up"] });
		await lift(OTHER, "2026-12-01T13:00:00Z", null);
		await lift(WS, "2026-12-01T14:00:00Z", null, "workspace.network_throttled");
		expect(await lastLift(WS, "down")).toBe("2026-12-01T09:00:00.000Z");
		expect(await lastLift(OTHER, "up")).toBe("2026-12-01T13:00:00.000Z");
		expect(await lastLift(WS, "sideways")).toBeNull();
	});

	test("it runs as its owner with a pinned search path and is not open to everyone", async () => {
		const { rows } = await sql<{
			secdef: boolean;
			config: string[] | null;
			public_execute: boolean;
		}>`select p.prosecdef as secdef, p.proconfig as config,
				has_function_privilege('public', p.oid, 'EXECUTE') as public_execute
			from pg_proc p
			where p.proname = 'last_network_lift_at'`.execute(t.db);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.secdef).toBe(true);
		expect(rows[0]?.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
		expect(rows[0]?.public_execute).toBe(false);
	});

	test("rolling back drops the function", async () => {
		await down();
		try {
			const { rows } =
				await sql`select 1 from pg_proc where proname = 'last_network_lift_at'`.execute(
					t.db,
				);
			expect(rows).toHaveLength(0);
		} finally {
			await up();
		}
	});
});
