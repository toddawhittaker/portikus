import { type Kysely, sql } from "kysely";

/**
 * The login handshake remembers the target link URI and the deployment hint
 * the platform sent, so the launch can compare them with its own token
 * (SPEC.md section 5.1, issue #2481). Nullable: a login that sent neither
 * stores nothing, and rows already waiting when this ships carry no hint.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table lti_login_states
		add column target_link_uri text,
		add column deployment_id text`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table lti_login_states
		drop column target_link_uri,
		drop column deployment_id`.execute(db);
}
