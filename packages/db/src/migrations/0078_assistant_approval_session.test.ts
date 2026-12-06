import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestDb, dbDescribe, insertTestUser, type TestDb } from "../testing.js";
import { down, up } from "./0078_assistant_approval_session.js";

/**
 * An approval card is bound to the session that saw it (SPEC.md section
 * 20.5, "Cards"). On upgrade a card still waiting expires, with the events
 * the sweep writes, and the stored AI provider key is kept.
 */

dbDescribe("migration 0078_assistant_approval_session", () => {
	let t: TestDb;
	const raw = () => t.db as unknown as Kysely<unknown>;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});

	async function column() {
		const { rows } = await sql<{ is_nullable: string }>`
			select is_nullable from information_schema.columns
			where table_name = 'assistant_approvals' and column_name = 'session_id'
		`.execute(t.db);
		return rows;
	}

	async function approval(conversationId: string, toolCallId: string, status: string) {
		await sql`insert into assistant_approvals
			(conversation_id, tool_call_id, operation, input, risk, status)
			values (${conversationId}, ${toolCallId}, 'users.disable', '{}', 'destructive', ${status})`.execute(
			raw(),
		);
	}

	test("pending cards expire with the sweep's events; decided cards and the AI key stay", async () => {
		await t.truncate();
		await down(raw());
		expect(await column()).toEqual([]);
		const user = await insertTestUser(t.db, { role: "administrator" });
		const conversation = await t.db
			.insertInto("assistant_conversations")
			.values({ user_id: user, read_only: false })
			.returning("id")
			.executeTakeFirstOrThrow();
		await t.db
			.insertInto("assistant_events")
			.values({
				conversation_id: conversation.id,
				seq: 1,
				event: JSON.stringify({ type: "turn.started", at: 1 }),
			})
			.execute();
		await approval(conversation.id, "waiting", "pending");
		await approval(conversation.id, "done", "approved");
		await t.db
			.updateTable("ai_settings")
			.set({ key_sealed: "sealed-synthetic", key_hint: "1234" })
			.execute();

		await up(raw());
		expect(await column()).toEqual([{ is_nullable: "YES" }]);
		const rows = await t.db
			.selectFrom("assistant_approvals")
			.select(["tool_call_id", "status", "session_id"])
			.orderBy("tool_call_id")
			.execute();
		expect(rows).toEqual([
			{ tool_call_id: "done", status: "approved", session_id: null },
			{ tool_call_id: "waiting", status: "expired", session_id: null },
		]);
		const events = await t.db
			.selectFrom("assistant_events")
			.select(["seq", "event"])
			.where("conversation_id", "=", conversation.id)
			.orderBy("seq")
			.execute();
		expect(events).toEqual([
			{ seq: 1, event: { type: "turn.started", at: 1 } },
			{ seq: 2, event: { type: "card.resolved", id: "waiting" } },
			{
				seq: 3,
				event: {
					type: "tool.output",
					id: "waiting",
					part: {
						type: "text",
						text: JSON.stringify({
							code: "EXPIRED",
							message: "Nobody answered the approval in time. It did not run.",
						}),
					},
				},
			},
			{ seq: 4, event: { type: "tool.finished", id: "waiting", isError: true } },
		]);
		const settings = await t.db
			.selectFrom("ai_settings")
			.select(["key_sealed", "key_hint"])
			.executeTakeFirstOrThrow();
		expect(settings).toEqual({ key_sealed: "sealed-synthetic", key_hint: "1234" });
	});

	test("the card follows its session's new ID and loses it when the session ends", async () => {
		await t.truncate();
		const user = await insertTestUser(t.db, { role: "administrator" });
		const conversation = await t.db
			.insertInto("assistant_conversations")
			.values({ user_id: user, read_only: false })
			.returning("id")
			.executeTakeFirstOrThrow();
		await t.db
			.insertInto("sessions")
			.values({
				id: "session-old",
				user_id: user,
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			})
			.execute();
		await approval(conversation.id, "card", "pending");
		await t.db
			.updateTable("assistant_approvals")
			.set({ session_id: "session-old" })
			.execute();
		const sessionOf = async () =>
			(
				await t.db
					.selectFrom("assistant_approvals")
					.select("session_id")
					.executeTakeFirstOrThrow()
			).session_id;

		await t.db
			.updateTable("sessions")
			.set({ id: "session-new" } as never)
			.where("id", "=", "session-old")
			.execute();
		expect(await sessionOf()).toBe("session-new");
		await t.db.deleteFrom("sessions").execute();
		expect(await sessionOf()).toBeNull();

		await down(raw());
		expect(await column()).toEqual([]);
		await up(raw());
	});
});
