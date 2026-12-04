import type { Kysely } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { up as stepUp } from "./0069_destructive_key_expiry.js";

/** An upgrade brings every destructive key within 30 days (SPEC.md section 20.4). */

const DAY_MS = 24 * 3600 * 1000;

dbDescribe("migration 0069_destructive_key_expiry", () => {
	let t: TestDb;
	const up = () => stepUp(t.db as unknown as Kysely<unknown>);

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function key(
		userId: string,
		name: string,
		scope: "read" | "write" | "destructive",
		periodDays: number | null,
		expiresAt: Date | null,
	) {
		await t.db
			.insertInto("api_keys")
			.values({
				user_id: userId,
				name,
				token_hash: `hash-${name}`,
				display_prefix: `portikus_${name}`,
				scope,
				period_days: periodDays,
				expires_at: expiresAt,
			})
			.execute();
	}

	test("a never-expiring destructive key expires 30 days out; read and write keys are untouched", async () => {
		await t.truncate();
		const user = await t.db
			.insertInto("users")
			.values({
				oidc_issuer: "urn:portikus:dex",
				oidc_subject: "sub-1",
				display_name: "Ada",
				role: "administrator",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		const soon = new Date(Date.now() + 5 * DAY_MS);
		await key(user.id, "dnev", "destructive", null, null);
		await key(user.id, "d90", "destructive", 90, new Date(Date.now() + 80 * DAY_MS));
		await key(user.id, "d7", "destructive", 7, soon);
		await key(user.id, "rnev", "read", null, null);
		await key(user.id, "wnev", "write", null, null);
		await key(user.id, "w90", "write", 90, new Date(Date.now() + 80 * DAY_MS));

		const before = Date.now();
		await up();
		const after = Date.now();

		const rows = await t.db
			.selectFrom("api_keys")
			.select(["name", "period_days", "expires_at"])
			.execute();
		const by = new Map(rows.map((r) => [r.name, r]));
		for (const name of ["dnev", "d90"]) {
			const row = by.get(name);
			expect(row?.period_days).toBe(30);
			const at = row?.expires_at?.getTime() ?? 0;
			expect(at).toBeGreaterThanOrEqual(before + 30 * DAY_MS - 5_000);
			expect(at).toBeLessThanOrEqual(after + 30 * DAY_MS + 5_000);
		}
		expect(by.get("d7")).toMatchObject({ period_days: 7, expires_at: soon });
		expect(by.get("rnev")).toMatchObject({ period_days: null, expires_at: null });
		expect(by.get("wnev")).toMatchObject({ period_days: null, expires_at: null });
		expect(by.get("w90")?.period_days).toBe(90);
	});
});
