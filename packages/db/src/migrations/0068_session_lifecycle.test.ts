import type { Kysely } from "kysely";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, type TestDb } from "../testing.js";
import { down as stepDown, up as stepUp } from "./0068_session_lifecycle.js";

/** Sessions record their last request, and a session's rows follow a new ID (SPEC.md section 5.3). */

dbDescribe("migration 0068_session_lifecycle", () => {
	let t: TestDb;
	const up = () => stepUp(t.db as unknown as Kysely<unknown>);
	const down = () => stepDown(t.db as unknown as Kysely<unknown>);

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function seedSession(): Promise<string> {
		const user = await t.db
			.insertInto("users")
			.values({
				oidc_issuer: "https://idp.test",
				oidc_subject: "s1",
				email: null,
				display_name: "S",
				role: "student",
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		await t.db
			.insertInto("sessions")
			.values({
				id: "old-id",
				user_id: user.id,
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			})
			.execute();
		await sql`insert into account_link_intents (state_hash, session_id, course_user_id, expires_at)
			values ('st', 'old-id', ${user.id}, now() + interval '1 hour')`.execute(t.db);
		return user.id;
	}

	test("an existing session gets a last-seen time", async () => {
		await t.truncate();
		await down();
		try {
			await seedSession();
		} finally {
			await up();
		}
		const row = await t.db
			.selectFrom("sessions")
			.select("last_seen_at")
			.executeTakeFirstOrThrow();
		expect(row.last_seen_at).toBeInstanceOf(Date);
	});

	test("a session's rows follow its new ID, and still go with it", async () => {
		await t.truncate();
		await seedSession();
		await t.db
			.updateTable("sessions")
			.set({ id: "new-id" })
			.where("id", "=", "old-id")
			.execute();
		const intents = await sql<{
			session_id: string;
		}>`select session_id from account_link_intents`.execute(t.db);
		expect(intents.rows).toEqual([{ session_id: "new-id" }]);
		await t.db.deleteFrom("sessions").execute();
		const left = await sql`select 1 from account_link_intents`.execute(t.db);
		expect(left.rows).toHaveLength(0);
	});

	test("down drops the column and refuses an ID change again", async () => {
		await t.truncate();
		await seedSession();
		await down();
		try {
			await expect(
				sql`select last_seen_at from sessions`.execute(t.db),
			).rejects.toThrow(/does not exist/);
			await expect(
				sql`update sessions set id = 'new-id' where id = 'old-id'`.execute(t.db),
			).rejects.toThrow(/foreign key/);
		} finally {
			await up();
		}
	});
});
