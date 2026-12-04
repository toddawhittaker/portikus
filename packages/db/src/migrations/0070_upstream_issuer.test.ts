import type { Kysely } from "kysely";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0070_upstream_issuer.js";

/** Each account records its upstream identity namespace (SPEC.md sections 5.1, 24.13). */

dbDescribe("migration 0070_upstream_issuer", () => {
	let t: TestDb;
	const up = () => stepUp(t.db as unknown as Kysely<unknown>);
	const down = () => stepDown(t.db as unknown as Kysely<unknown>);

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	test("an account made before the column has none until it signs in", async () => {
		await t.truncate();
		await down();
		try {
			await t.db
				.insertInto("users")
				.values({
					oidc_issuer: "urn:portikus:dex",
					oidc_subject: "sub-1",
					display_name: "Ada",
					role: "student",
				})
				.execute();
		} finally {
			await up();
		}
		const row = await t.db
			.selectFrom("users")
			.select("upstream_issuer")
			.executeTakeFirstOrThrow();
		expect(row.upstream_issuer).toBeNull();
	});

	test("down drops the column", async () => {
		await down();
		try {
			await expect(
				sql`select upstream_issuer from users`.execute(t.db),
			).rejects.toThrow(/does not exist/);
		} finally {
			await up();
		}
	});
});
