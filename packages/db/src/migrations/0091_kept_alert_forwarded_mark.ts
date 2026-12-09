import { type Kysely, sql } from "kysely";

/**
 * `notifications.forwarded_to_operator_at`: when the worker was done sending
 * a kept administrator alert off the site (SPEC.md section 20.3). The worker
 * sends each kept row that has none, and sets it once an install-time channel
 * takes the alert or after its last retry, so an alert whose transaction
 * commits after a newer one was sent still goes. Kept rows already in the
 * table count as sent, so an upgrade sends no old alert again. It replaces
 * the single time mark of 0090, whose column stays but is no longer read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table notifications
		add column forwarded_to_operator_at timestamptz`.execute(db);
	await sql`update notifications set forwarded_to_operator_at = now() where kept`.execute(
		db,
	);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table notifications drop column forwarded_to_operator_at`.execute(db);
}
