import { type Kysely, sql } from "kysely";

/**
 * When an emailed link's mail went out (SPEC.md section 5.3). A reset
 * request reuses only a link that was sent; a link still being sent has it
 * empty. Before this, a sent link was told apart by an expiry more than five
 * minutes after its creation, so those rows are marked sent at creation.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table account_email_tokens add column sent_at timestamptz`.execute(
		db,
	);
	await sql`update account_email_tokens set sent_at = created_at
		where expires_at > created_at + interval '5 minutes'`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table account_email_tokens drop column sent_at`.execute(db);
}
