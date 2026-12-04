import { type Kysely, sql } from "kysely";

/**
 * The upstream identity namespace each Dex account signed in under: the
 * provider and its issuer or tenant, never Portikus's own address (SPEC.md
 * sections 5.1 and 24.13). Dex keeps a connector's ID when its upstream
 * issuer changes, so the subject alone cannot tell two providers' people
 * apart. Null until the account's next sign-in records it.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`alter table users add column upstream_issuer text`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
	await sql`alter table users drop column upstream_issuer`.execute(db);
}
