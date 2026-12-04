import { type Kysely, sql } from "kysely";

/**
 * The request ID that also appears on the request's journal log lines
 * (SPEC.md section 24.11, STACK.md section 15), so an audit row and the log
 * lines of the same request can be joined. Rows written outside a request,
 * by the worker or before this, leave it empty.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table audit_events add column request_id text`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table audit_events drop column request_id`.execute(db);
}
