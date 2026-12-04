import type { Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";

/**
 * Make every insert of an audit row with this action fail, as a lost
 * database would, to show the action fails closed (SPEC.md section 24.11).
 * Returns the undo.
 */
export async function failAuditFor(
	db: Kysely<Database>,
	action: string,
): Promise<() => Promise<void>> {
	await sql`create or replace function refuse_audit() returns trigger language plpgsql as $$
		begin raise exception 'audit refused'; end $$`.execute(db);
	await sql`drop trigger if exists refuse_audit on audit_events`.execute(db);
	await sql
		.raw(
			`create trigger refuse_audit before insert on audit_events
			for each row when (new.action = '${action.replaceAll("'", "''")}')
			execute function refuse_audit()`,
		)
		.execute(db);
	return async () => {
		await sql`drop trigger if exists refuse_audit on audit_events`.execute(db);
		await sql`drop function if exists refuse_audit()`.execute(db);
	};
}
