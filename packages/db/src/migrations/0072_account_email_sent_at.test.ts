import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down, up } from "./0072_account_email_sent_at.js";

/** Emailed links record when their mail went out (SPEC.md section 5.3). */

dbDescribe("migration 0072_account_email_sent_at", () => {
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
			where table_name = 'account_email_tokens' and column_name = 'sent_at'
		`.execute(t.db);
		return rows;
	}

	test("marks links with a full lifetime sent, leaves one still in its send window unsent, and goes back down", async () => {
		await t.truncate();
		await down(raw());
		expect(await column()).toEqual([]);
		const user = await t.db
			.insertInto("users")
			.values({
				oidc_issuer: "https://idp.example",
				oidc_subject: "s",
				email: "a@example.edu",
				display_name: "A",
				role: "student",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		await sql`insert into account_email_tokens
			(user_id, purpose, token_hash, created_at, expires_at) values
			(${user.id}, 'reset', 'sent', '2026-12-01T10:00:00Z', '2026-12-01T10:30:00Z'),
			(${user.id}, 'reset', 'sending', '2026-12-01T10:00:00Z', '2026-12-01T10:05:00Z')`.execute(
			t.db,
		);

		await up(raw());
		expect(await column()).toEqual([
			{ data_type: "timestamp with time zone", is_nullable: "YES" },
		]);
		const rows = await t.db
			.selectFrom("account_email_tokens")
			.select(["token_hash", "sent_at"])
			.orderBy("token_hash")
			.execute();
		expect(rows).toEqual([
			{ token_hash: "sending", sent_at: null },
			{ token_hash: "sent", sent_at: new Date("2026-12-01T10:00:00Z") },
		]);
	});
});
