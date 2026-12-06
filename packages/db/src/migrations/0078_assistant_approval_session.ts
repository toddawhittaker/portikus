import { type Kysely, sql } from "kysely";

/**
 * The text the model reads for a card nobody answered in time, as the API
 * stored it when this migration was written.
 */
const EXPIRED_TEXT = JSON.stringify({
	code: "EXPIRED",
	message: "Nobody answered the approval in time. It did not run.",
});

/** Append one event to a conversation with the next seq. */
async function append(db: Kysely<unknown>, conversationId: string, event: object) {
	await sql`insert into assistant_events (conversation_id, seq, event)
		select ${conversationId}, coalesce(max(seq), 0) + 1, ${JSON.stringify(event)}::jsonb
		from assistant_events where conversation_id = ${conversationId}`.execute(db);
}

/**
 * An approval card is bound to the session that saw it, and follows that
 * session's ID when a proof changes it (SPEC.md sections 5.3 and 20.5,
 * "Cards"). A card still waiting has no session to bind, so it expires,
 * with the same events the retention sweep writes, and its conversation
 * can ask again. The stored AI provider key is not touched.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table assistant_approvals add column session_id text null
		references sessions (id) on delete set null on update cascade`.execute(db);
	const { rows } = await sql<{ conversation_id: string; tool_call_id: string }>`
		update assistant_approvals set status = 'expired', decided_at = now()
		where status = 'pending'
		returning conversation_id, tool_call_id`.execute(db);
	for (const row of rows) {
		const id = row.tool_call_id;
		await append(db, row.conversation_id, { type: "card.resolved", id });
		await append(db, row.conversation_id, {
			type: "tool.output",
			id,
			part: { type: "text", text: EXPIRED_TEXT },
		});
		await append(db, row.conversation_id, { type: "tool.finished", id, isError: true });
	}
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table assistant_approvals drop column session_id`.execute(db);
}
