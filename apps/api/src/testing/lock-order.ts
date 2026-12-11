import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";

/**
 * Show that `operation` locks the account rows named by `ids` in id order
 * (SPEC.md section 24, concurrent administrator changes). A second
 * transaction holds the row with the second lowest id, so the operation
 * stops there; at that moment the lowest row must be locked by the operation
 * and the highest must still be free. Returns what the operation returns
 * once the held row is released.
 */
export async function inLockOrder<T>(
	db: Kysely<Database>,
	ids: readonly string[],
	operation: () => Promise<T>,
): Promise<T> {
	const sorted = [...ids].sort();
	const [lowest, held] = sorted;
	const highest = sorted[sorted.length - 1];
	if (sorted.length < 3 || !lowest || !held || !highest) {
		throw new Error("a lock order needs at least three rows");
	}

	let release: () => void = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let holding: () => void = () => {};
	const hold = new Promise<void>((resolve) => {
		holding = resolve;
	});
	const holder = db.transaction().execute(async (trx) => {
		await trx
			.selectFrom("users")
			.select("id")
			.where("id", "=", held)
			.forUpdate()
			.execute();
		holding();
		await released;
	});
	await hold;

	const running = operation();
	let outcome = "the operation never reached the lowest row";
	try {
		for (let attempt = 0; attempt < 500; attempt++) {
			const free: string[] = await db.transaction().execute(async (trx) => {
				const rows = await trx
					.selectFrom("users")
					.select("id")
					.where("id", "in", [lowest, highest])
					.forUpdate()
					.skipLocked()
					.execute();
				return rows.map((row) => row.id);
			});
			if (!free.includes(lowest)) {
				outcome = free.includes(highest)
					? "ok"
					: "the highest row was locked before the held one";
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	} finally {
		release();
		await holder;
	}
	const result = await running;
	if (outcome !== "ok") throw new Error(outcome);
	return result;
}
