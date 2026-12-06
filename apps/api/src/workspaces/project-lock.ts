import type { Database } from "@portikus/db";
import type { Kysely, Transaction } from "kysely";

/**
 * Lock a project's row for the rest of the transaction and say whether it is
 * still active. Archive updates the same row, so a grant start that calls
 * this either waits for an archive and sees it, or commits first and is
 * ended by it: no open grant outlives an archive (SPEC.md §5.2, §24.11).
 */
export async function lockActiveProject(
	trx: Transaction<Database> | Kysely<Database>,
	projectId: string,
): Promise<boolean> {
	const row = await trx
		.selectFrom("projects")
		.select("state")
		.where("id", "=", projectId)
		.forUpdate()
		.executeTakeFirst();
	return row?.state === "active";
}
