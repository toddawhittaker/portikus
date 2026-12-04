import { type Kysely, sql } from "kysely";

/** The tables whose rows belong to one session, by their foreign key's name. */
const SESSION_CHILDREN = [
	["preview_grants", "preview_grants_session_id_fkey"],
	["preview_sessions", "preview_sessions_session_id_fkey"],
	["account_link_intents", "account_link_intents_session_id_fkey"],
] as const;

async function setSessionKeys(db: Kysely<unknown>, onUpdate: "cascade" | "no action") {
	for (const [table, constraint] of SESSION_CHILDREN) {
		await sql`alter table ${sql.table(table)} drop constraint ${sql.id(constraint)}`.execute(
			db,
		);
		await sql`alter table ${sql.table(table)} add constraint ${sql.id(constraint)}
			foreign key (session_id) references sessions (id)
			on delete cascade on update ${sql.raw(onUpdate)}`.execute(db);
	}
}

/**
 * The idle limit's last request time, and a session ID that can change in
 * place while what belongs to the session follows it (SPEC.md section 5.3).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table sessions add column last_seen_at timestamptz not null default now()`.execute(
		db,
	);
	await setSessionKeys(db, "cascade");
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await setSessionKeys(db, "no action");
	await sql`alter table sessions drop column last_seen_at`.execute(db);
}
