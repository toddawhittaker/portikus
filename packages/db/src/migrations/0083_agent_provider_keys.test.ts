import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";

/** A student's provider key is sealed, shown by four characters, and one per provider (SPEC.md sections 10.6 and 24.8). */

dbDescribe("migration 0083_agent_provider_keys", () => {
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

	function key(userId: string, provider: "anthropic" | "openai" = "anthropic") {
		return { user_id: userId, provider, key_sealed: "sealed", key_hint: "abcd" };
	}

	test("a new key is stamped with its issue time and has no issuer unless one is given", async () => {
		const id = await insertTestUser(t.db);
		const row = await t.db
			.insertInto("agent_provider_keys")
			.values(key(id))
			.returningAll()
			.executeTakeFirstOrThrow();
		expect(row.issued_at).toBeInstanceOf(Date);
		expect(row.issued_by).toBeNull();
	});

	test("a person has one key for each provider", async () => {
		const id = await insertTestUser(t.db);
		await t.db.insertInto("agent_provider_keys").values(key(id)).execute();
		await t.db.insertInto("agent_provider_keys").values(key(id, "openai")).execute();
		await expect(
			t.db.insertInto("agent_provider_keys").values(key(id)).execute(),
		).rejects.toThrow(/duplicate key|unique/);
	});

	test("the provider is one of the two offered, and the hint is four characters", async () => {
		const id = await insertTestUser(t.db);
		await expect(
			sql`insert into agent_provider_keys (user_id, provider, key_sealed, key_hint)
				values (${id}, 'gemini', 's', 'abcd')`.execute(t.db),
		).rejects.toThrow(/check/);
		for (const hint of ["", "abc", "abcde"]) {
			await expect(
				t.db
					.insertInto("agent_provider_keys")
					.values({ ...key(id), key_hint: hint })
					.execute(),
			).rejects.toThrow(/check/);
		}
	});

	test("the sealed key and the hint are required", async () => {
		const id = await insertTestUser(t.db);
		await expect(
			sql`insert into agent_provider_keys (user_id, provider, key_hint)
				values (${id}, 'openai', 'abcd')`.execute(t.db),
		).rejects.toThrow(/not-null|null value/);
		await expect(
			sql`insert into agent_provider_keys (user_id, provider, key_sealed)
				values (${id}, 'openai', 's')`.execute(t.db),
		).rejects.toThrow(/not-null|null value/);
	});

	test("removing the person removes their keys; removing the issuer keeps the key", async () => {
		const owner = await insertTestUser(t.db);
		const admin = await insertTestUser(t.db, { role: "administrator" });
		await t.db
			.insertInto("agent_provider_keys")
			.values({ ...key(owner), issued_by: admin })
			.execute();
		await t.db.deleteFrom("users").where("id", "=", admin).execute();
		const kept = await t.db
			.selectFrom("agent_provider_keys")
			.select("issued_by")
			.execute();
		expect(kept).toEqual([{ issued_by: null }]);
		await t.db.deleteFrom("users").where("id", "=", owner).execute();
		expect(
			await t.db.selectFrom("agent_provider_keys").select("user_id").execute(),
		).toEqual([]);
	});

	test("the table has no revoked column: a revoke deletes the row", async () => {
		const columns = await sql<{ column_name: string }>`
			select column_name from information_schema.columns
			where table_name = 'agent_provider_keys' order by ordinal_position`.execute(t.db);
		expect(columns.rows.map((r) => r.column_name)).toEqual([
			"user_id",
			"provider",
			"key_sealed",
			"key_hint",
			"issued_at",
			"issued_by",
		]);
	});
});
