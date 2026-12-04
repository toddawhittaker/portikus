import { type Kysely, sql } from "kysely";

/**
 * A destructive key expires within 30 days (SPEC.md section 20.4, Key
 * states). A destructive key with no period or a longer one gets a 30-day
 * period, so a renewal stays inside the limit, and expires at the latest 30
 * days after the upgrade. Data only: the API refuses the longer periods.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
	await sql`
		update api_keys
		set period_days = 30,
			expires_at = least(coalesce(expires_at, 'infinity'), now() + interval '30 days')
		where scope = 'destructive' and (period_days is null or period_days > 30)
	`.execute(db);
}

/** The keys' old periods are not kept, so there is nothing to put back. */
export async function down(_db: Kysely<unknown>): Promise<void> {}
