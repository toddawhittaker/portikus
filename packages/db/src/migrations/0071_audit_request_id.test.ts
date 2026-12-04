import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down, up } from "./0071_audit_request_id.js";

/** Audit rows carry the request ID; older rows and the worker's leave it empty (SPEC.md section 24.11). */

dbDescribe("migration 0071_audit_request_id", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function column() {
		const { rows } = await sql<{ data_type: string; is_nullable: string }>`
			select data_type, is_nullable from information_schema.columns
			where table_name = 'audit_events' and column_name = 'request_id'
		`.execute(t.db);
		return rows;
	}

	test("adds a nullable text column, keeps existing rows with it empty, and goes back down", async () => {
		await t.truncate();
		await down(raw());
		expect(await column()).toEqual([]);
		await sql`insert into audit_events (actor, target, action, result)
			values ('worker', 't', 'older', 'ok')`.execute(t.db);

		await up(raw());
		expect(await column()).toEqual([{ data_type: "text", is_nullable: "YES" }]);
		const rows = await t.db
			.selectFrom("audit_events")
			.select(["action", "request_id"])
			.execute();
		expect(rows).toEqual([{ action: "older", request_id: null }]);
	});
});
