import { createDb, type Database } from "@portikus/db";
import { type Kysely, sql } from "kysely";

/**
 * Run `hold` in a transaction on a connection of its own and keep it open
 * until `commit` is called, so a request can be sent while it holds its
 * locks or uncommitted rows.
 */
export async function holdOpen(
	hold: (trx: Kysely<Database>) => Promise<void>,
): Promise<{ commit: () => Promise<void> }> {
	const own = createDb(process.env.TEST_DATABASE_URL ?? "", 1);
	let release = (): void => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let ready = (): void => {};
	const held = new Promise<void>((resolve) => {
		ready = resolve;
	});
	const done = own.transaction().execute(async (trx) => {
		await hold(trx);
		ready();
		await released;
	});
	await held;
	return {
		commit: async () => {
			release();
			await done;
			await own.destroy();
		},
	};
}

/** True once some statement in this database waits on a lock. */
export async function someoneWaits(db: Kysely<Database>): Promise<boolean> {
	const { rows } = await sql<{ waiting: number }>`
		select count(*)::int as waiting from pg_stat_activity
		where datname = current_database() and wait_event_type = 'Lock'
	`.execute(db);
	return (rows[0]?.waiting ?? 0) > 0;
}
