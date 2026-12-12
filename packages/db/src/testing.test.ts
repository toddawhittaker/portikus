import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	assertTestDbInCi,
	createTestDb,
	dbDescribe,
	dbTest,
	insertTestUser,
	MOCK_INVITED_EMAILS,
	type TestDb,
} from "./testing.js";

/**
 * The shared truncate must leave every table empty or at its seed value, so a
 * test file never inherits rows from the test before it (STACK.md section 13).
 */

/** Tables a fresh database holds rows in: migrations or the test setup seed them. */
const SEEDED = [
	"account_invitations",
	"ai_settings",
	"backup_status",
	"kysely_migration",
	"kysely_migration_lock",
];

async function tableNames(t: TestDb): Promise<string[]> {
	const { rows } = await sql<{ table_name: string }>`
		select table_name from information_schema.tables
		where table_schema = 'public' and table_type = 'BASE TABLE'
		order by table_name`.execute(t.db);
	return rows.map((row) => row.table_name);
}

/** Every table's rows as JSON, without the columns a clock sets. */
async function contents(t: TestDb): Promise<Record<string, unknown[]>> {
	const out: Record<string, unknown[]> = {};
	for (const name of await tableNames(t)) {
		const { rows } = await sql<{ row: Record<string, unknown> }>`
			select to_jsonb(r) as row from ${sql.table(name)} r`.execute(t.db);
		out[name] = rows
			.map(({ row }) =>
				Object.fromEntries(
					Object.entries(row).filter(
						([column]) => !column.endsWith("_at") && column !== "id",
					),
				),
			)
			.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
	}
	return out;
}

dbDescribe("TestDb.truncate", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t.close();
	});

	dbTest(
		"a fresh database seeds only the tables truncate knows to reseed",
		async () => {
			const counts: string[] = [];
			for (const name of await tableNames(t)) {
				const { rows } = await sql<{ n: number }>`
				select count(*)::int as n from ${sql.table(name)}`.execute(t.db);
				if ((rows[0]?.n ?? 0) > 0) counts.push(name);
			}
			expect(counts).toEqual(SEEDED);
		},
	);

	dbTest("leaves every table empty or at its seed value", async () => {
		const fresh = await contents(t);
		const userId = await insertTestUser(t.db);
		await sql`insert into health_samples (sample) values ('{}')`.execute(t.db);
		// Its person is set to null when they go, so it would survive their deletion.
		await sql`insert into ai_usage_days (day, user_id, purpose, model)
			values ('2026-12-01', ${userId}, 'pricing', 'model-a')`.execute(t.db);
		const run = await t.db
			.insertInto("price_runs")
			.values({ trigger: "manual" })
			.returning("id")
			.executeTakeFirstOrThrow();
		const figures = {
			provider: "openai" as const,
			model: "model-a",
			input_price_per_million: 1,
			cache_read_ratio: 0.5,
			cache_write_ratio: 1,
			cache_ttl_seconds: 300,
			source_url: "https://prices.test.invalid",
			source_quote: "one dollar",
		};
		await t.db.insertInto("model_prices").values(figures).execute();
		await t.db
			.insertInto("price_proposals")
			.values({ run_id: run.id, ...figures })
			.execute();
		await t.db
			.updateTable("ai_settings")
			.set({ enabled: true, monthly_token_cap: 1 })
			.execute();
		await sql`update backup_status set host = '{"ok":true}', host_reported_at = now()`.execute(
			t.db,
		);
		await sql`delete from account_invitations where email = ${MOCK_INVITED_EMAILS[0]}`.execute(
			t.db,
		);
		expect(await contents(t)).not.toEqual(fresh);

		await t.truncate();

		expect(await contents(t)).toEqual(fresh);
	});

	dbTest(
		"a table added by a later migration is emptied without a code change",
		async () => {
			await sql`create table zz_later (id serial primary key, owner uuid references users (id))`.execute(
				t.db,
			);
			try {
				const userId = await insertTestUser(t.db);
				await sql`insert into zz_later (owner) values (${userId})`.execute(t.db);
				await t.truncate();
				const { rows } = await sql<{ n: number }>`
				select count(*)::int as n from zz_later`.execute(t.db);
				expect(rows[0]?.n).toBe(0);
			} finally {
				await sql`drop table zz_later`.execute(t.db);
			}
		},
	);
});

describe("assertTestDbInCi", () => {
	test("throws in CI without a test database", () => {
		expect(() => assertTestDbInCi({ CI: "true" })).toThrow(/TEST_DATABASE_URL/);
	});

	test("passes in CI with a test database", () => {
		expect(() =>
			assertTestDbInCi({ CI: "true", TEST_DATABASE_URL: "postgres://x/y" }),
		).not.toThrow();
	});

	test("passes outside CI with or without a test database", () => {
		expect(() => assertTestDbInCi({})).not.toThrow();
		expect(() =>
			assertTestDbInCi({ TEST_DATABASE_URL: "postgres://x/y" }),
		).not.toThrow();
	});
});
