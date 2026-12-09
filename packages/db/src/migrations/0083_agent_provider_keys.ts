import { type Kysely, sql } from "kysely";

/**
 * Per-student coding-agent provider keys (SPEC.md sections 10.6 and 24.8).
 * An administrator uploads one key per student and provider; the key is sealed
 * with `sealSecret` and never read back, only its last four characters are
 * kept for display. A revoke deletes the row, so there is no revoked column:
 * the audit row records who revoked and when. A person's keys go with them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`create table agent_provider_keys (
		user_id uuid not null references users (id) on delete cascade,
		provider text not null check (provider in ('anthropic', 'openai')),
		key_sealed text not null,
		key_hint text not null check (char_length(key_hint) = 4),
		issued_at timestamptz not null default now(),
		issued_by uuid references users (id) on delete set null,
		primary key (user_id, provider)
	)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop table agent_provider_keys`.execute(db);
}
