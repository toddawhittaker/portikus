import type { Database } from "@portikus/db";
import type { Kysely, RootOperationNode } from "kysely";

/**
 * A copy of `db` that runs `act` once, right after the first select without a
 * row lock has answered: the gap another request can slip into between a read
 * and the write that relies on it.
 */
export function afterFirstUnlockedSelect(
	db: Kysely<Database>,
	act: () => Promise<void>,
): Kysely<Database> {
	const unlocked = new Set<unknown>();
	let fired = false;
	return db.withPlugin({
		transformQuery({ node, queryId }) {
			const root: RootOperationNode = node;
			if (root.kind === "SelectQueryNode" && !root.endModifiers) {
				unlocked.add(queryId);
			}
			return node;
		},
		async transformResult({ result, queryId }) {
			if (!fired && unlocked.has(queryId)) {
				fired = true;
				await act();
			}
			return result;
		},
	});
}
