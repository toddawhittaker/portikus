import { dbDescribe, insertTestUser } from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import { expect, test } from "vitest";
import { useApiWorld } from "../testing/test-support.js";
import { EXPIRED_TEXT } from "./cards.js";
import { createAssistantHub } from "./hub.js";
import {
	closeLeftOpenTurns,
	startAssistantRetention,
	sweepAssistant,
} from "./retention.js";
import {
	appendEvent,
	createConversation,
	insertApproval,
	loadEvents,
} from "./store.js";

/** Conversations go 30 days after last use, and unanswered cards expire in 30 minutes (SPEC.md sections 20.4 and 20.5). */

const world = useApiWorld({ mock: false, server: false });

const DAY = 24 * 60 * 60_000;

async function conversation(userId: string, lastActive: Date): Promise<string> {
	const row = await createConversation(world.db, {
		userId,
		courseId: null,
		context: null,
		readOnly: false,
	});
	await world.db
		.updateTable("assistant_conversations")
		.set({ last_active_at: lastActive.toISOString() })
		.where("id", "=", row.id)
		.execute();
	return row.id;
}

dbDescribe("assistant retention", () => {
	test("deletes only conversations last used more than 30 days ago", async () => {
		const user = await insertTestUser(world.db);
		const now = new Date("2026-11-15T12:00:00Z");
		const old = await conversation(user, new Date(now.getTime() - 30 * DAY - 60_000));
		const edge = await conversation(user, new Date(now.getTime() - 30 * DAY + 60_000));
		const fresh = await conversation(user, now);
		await appendEvent(world.db, old, 1, { type: "turn.started", at: 1 });
		const result = await sweepAssistant(world.db, createAssistantHub(world.db), now);
		expect(result).toEqual({ deleted: 1, expired: 0 });
		const left = await world.db
			.selectFrom("assistant_conversations")
			.select("id")
			.execute();
		expect(left.map((r) => r.id).sort()).toEqual([edge, fresh].sort());
		expect(await loadEvents(world.db, old)).toEqual([]);
	});

	test("expires cards pending for 30 minutes and tells the conversation", async () => {
		const user = await insertTestUser(world.db);
		const id = await conversation(user, new Date());
		await world.db
			.insertInto("sessions")
			.values({
				id: "session-1",
				user_id: user,
				expires_at: new Date(Date.now() + DAY).toISOString(),
			})
			.execute();
		for (const call of ["old", "new"]) {
			await insertApproval(world.db, {
				conversationId: id,
				toolCallId: call,
				operation: "users.disable",
				input: {},
				risk: "destructive",
				confirmText: "users.disable",
				sessionId: "session-1",
			});
		}
		const now = new Date();
		await world.db
			.updateTable("assistant_approvals")
			.set({ created_at: new Date(now.getTime() - 30 * 60_000) } as never)
			.where("tool_call_id", "=", "old")
			.execute();
		await world.db
			.updateTable("assistant_approvals")
			.set({ created_at: new Date(now.getTime() - 30 * 60_000 + 1000) } as never)
			.where("tool_call_id", "=", "new")
			.execute();
		const result = await sweepAssistant(world.db, createAssistantHub(world.db), now);
		expect(result).toEqual({ deleted: 0, expired: 1 });
		const rows = await world.db
			.selectFrom("assistant_approvals")
			.select(["tool_call_id", "status"])
			.orderBy("tool_call_id")
			.execute();
		expect(rows).toEqual([
			{ tool_call_id: "new", status: "pending" },
			{ tool_call_id: "old", status: "expired" },
		]);
		expect((await loadEvents(world.db, id)).map((e) => e.event)).toMatchObject([
			{ type: "card.resolved", id: "old" },
			{ type: "tool.output", id: "old", part: { text: EXPIRED_TEXT } },
			{ type: "tool.finished", id: "old", isError: true },
		]);
	});

	test("at startup a turn left running is closed as interrupted", async () => {
		const user = await insertTestUser(world.db);
		const open = await conversation(user, new Date());
		const closed = await conversation(user, new Date());
		await appendEvent(world.db, open, 1, { type: "turn.started", at: 1 });
		await appendEvent(world.db, closed, 1, { type: "turn.started", at: 1 });
		await appendEvent(world.db, closed, 2, {
			type: "turn.finished",
			status: "done",
			at: 2,
		});
		const hub = createAssistantHub(world.db);
		const stop = startAssistantRetention({ db: world.db, hub, logger: silentLogger() });
		await stop();
		expect((await loadEvents(world.db, open)).at(-1)).toMatchObject({
			seq: 2,
			event: { type: "turn.finished", status: "interrupted" },
		});
		expect(await loadEvents(world.db, closed)).toHaveLength(2);
		expect(await closeLeftOpenTurns(world.db, hub)).toBe(0);
	});
});
