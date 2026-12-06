import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down, up } from "./0073_lti_login_target.js";

/** The login handshake keeps the target link URI and deployment hint (SPEC.md section 5.1, #2481). */

dbDescribe("migration 0073_lti_login_target", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function columns() {
		const { rows } = await sql<{ column_name: string; is_nullable: string }>`
			select column_name, is_nullable from information_schema.columns
			where table_name = 'lti_login_states'
				and column_name in ('target_link_uri', 'deployment_id')
			order by column_name
		`.execute(t.db);
		return rows;
	}

	test("adds two nullable columns, keeps a waiting row, and goes back down", async () => {
		await t.truncate();
		await down(raw());
		expect(await columns()).toEqual([]);
		await sql`insert into lti_login_states (state_hash, nonce, platform_issuer, client_id, expires_at)
			values ('waiting', 'n', 'https://lms.example', 'c', now() + interval '10 minutes')`.execute(
			t.db,
		);

		await up(raw());
		expect(await columns()).toEqual([
			{ column_name: "deployment_id", is_nullable: "YES" },
			{ column_name: "target_link_uri", is_nullable: "YES" },
		]);
		await t.db
			.insertInto("lti_login_states")
			.values({
				state_hash: "hinted",
				nonce: "n",
				platform_issuer: "https://lms.example",
				client_id: "c",
				target_link_uri: "https://portikus.example/lti/launch",
				deployment_id: "d1",
				expires_at: new Date(Date.now() + 600_000).toISOString(),
			})
			.execute();
		const rows = await t.db
			.selectFrom("lti_login_states")
			.select(["state_hash", "target_link_uri", "deployment_id"])
			.orderBy("state_hash")
			.execute();
		expect(rows).toEqual([
			{
				state_hash: "hinted",
				target_link_uri: "https://portikus.example/lti/launch",
				deployment_id: "d1",
			},
			{ state_hash: "waiting", target_link_uri: null, deployment_id: null },
		]);

		await down(raw());
		expect(await columns()).toEqual([]);
		await up(raw());
	});
});
