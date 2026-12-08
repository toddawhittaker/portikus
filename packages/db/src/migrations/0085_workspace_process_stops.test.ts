import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";

/**
 * A stop request is a fixed shape, answered once, and holds no text from the
 * workspace (SPEC.md sections 20.1 and 24.11, ADR 0087).
 */

dbDescribe("migration 0085_workspace_process_stops", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	async function workspace() {
		const owner = await insertTestUser(t.db);
		const row = await t.db
			.insertInto("workspaces")
			.values({ label: "ws-0085", owner_user_id: owner, state: "running" })
			.returning("id")
			.executeTakeFirstOrThrow();
		return { id: row.id, owner };
	}

	function request(workspaceId: string, extra: Record<string, unknown> = {}) {
		return {
			workspace_id: workspaceId,
			pid: 4242,
			start_ticks: 123456,
			signal: "SIGTERM",
			...extra,
		};
	}

	test("a new request is pending: no outcome, no finish time, stamped with its request time", async () => {
		const ws = await workspace();
		const row = await t.db
			.insertInto("workspace_process_stops")
			.values(request(ws.id) as never)
			.returningAll()
			.executeTakeFirstOrThrow();
		expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(row.requested_at).toBeInstanceOf(Date);
		expect(row.requested_by).toBeNull();
		expect(row.outcome).toBeNull();
		expect(row.done_at).toBeNull();
		expect(row.start_ticks).toBe("123456");
	});

	test("the signal is SIGTERM or SIGKILL and the pid is positive", async () => {
		const ws = await workspace();
		await t.db
			.insertInto("workspace_process_stops")
			.values(request(ws.id, { signal: "SIGKILL" }) as never)
			.execute();
		await expect(
			t.db
				.insertInto("workspace_process_stops")
				.values(request(ws.id, { signal: "SIGHUP" }) as never)
				.execute(),
		).rejects.toThrow(/check/);
		await expect(
			t.db
				.insertInto("workspace_process_stops")
				.values(request(ws.id, { pid: 0 }) as never)
				.execute(),
		).rejects.toThrow(/check/);
	});

	test("the outcome is one of the fixed set and is recorded together with the finish time", async () => {
		const ws = await workspace();
		for (const outcome of [
			"not_found",
			"changed",
			"protected",
			"exited",
			"running",
			"failed",
		] as const) {
			await t.db
				.insertInto("workspace_process_stops")
				.values({ ...request(ws.id), outcome, done_at: new Date() } as never)
				.execute();
		}
		await expect(
			sql`insert into workspace_process_stops
				(workspace_id, pid, start_ticks, signal, outcome, done_at)
				values (${ws.id}, 1, 1, 'SIGTERM', 'killed by a student', now())`.execute(t.db),
		).rejects.toThrow(/check/);
		await expect(
			t.db
				.insertInto("workspace_process_stops")
				.values({ ...request(ws.id), outcome: "exited" } as never)
				.execute(),
		).rejects.toThrow(/check/);
		await expect(
			t.db
				.insertInto("workspace_process_stops")
				.values({ ...request(ws.id), done_at: new Date() } as never)
				.execute(),
		).rejects.toThrow(/check/);
	});

	test("the partial index lists pending requests only", async () => {
		const ws = await workspace();
		await t.db
			.insertInto("workspace_process_stops")
			.values({ ...request(ws.id), outcome: "exited", done_at: new Date() } as never)
			.execute();
		const index = await sql<{ indexdef: string }>`
			select indexdef from pg_indexes
			where indexname = 'workspace_process_stops_pending_idx'`.execute(t.db);
		expect(index.rows[0]?.indexdef).toMatch(/requested_at/);
		expect(index.rows[0]?.indexdef).toMatch(/done_at IS NULL/);
	});

	test("removing the workspace removes its requests; removing the administrator keeps them", async () => {
		const ws = await workspace();
		const admin = await insertTestUser(t.db, { role: "administrator" });
		await t.db
			.insertInto("workspace_process_stops")
			.values(request(ws.id, { requested_by: admin }) as never)
			.execute();
		await t.db.deleteFrom("users").where("id", "=", admin).execute();
		const kept = await t.db
			.selectFrom("workspace_process_stops")
			.select("requested_by")
			.execute();
		expect(kept).toEqual([{ requested_by: null }]);
		await t.db.deleteFrom("workspaces").where("id", "=", ws.id).execute();
		expect(
			await t.db.selectFrom("workspace_process_stops").select("id").execute(),
		).toEqual([]);
	});
});
