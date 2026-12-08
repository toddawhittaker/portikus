import { type Kysely, sql } from "kysely";

/**
 * Administrator process stop requests (SPEC.md sections 20.1 and 24.11, ADR
 * 0087). The API writes a request, the worker has the controller signal the
 * process through `incus exec` and records what the host then saw. The API
 * never holds the controller token. `outcome` is a fixed set and no text from
 * the workspace is stored.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`create table workspace_process_stops (
		id uuid primary key default gen_random_uuid(),
		workspace_id uuid not null references workspaces (id) on delete cascade,
		pid integer not null check (pid > 0),
		start_ticks bigint not null check (start_ticks >= 0),
		signal text not null check (signal in ('SIGTERM', 'SIGKILL')),
		requested_by uuid references users (id) on delete set null,
		requested_at timestamptz not null default now(),
		outcome text check (outcome in
			('not_found', 'changed', 'protected', 'exited', 'running', 'failed')),
		done_at timestamptz,
		check ((outcome is null) = (done_at is null))
	)`.execute(db);
	await sql`create index workspace_process_stops_pending_idx
		on workspace_process_stops (requested_at) where done_at is null`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`drop table workspace_process_stops`.execute(db);
}
