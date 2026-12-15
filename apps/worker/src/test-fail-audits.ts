import type { KyselyPlugin } from "kysely";

/** Fails every audit insert, as a dropped connection would between the state change and its audit row. */
export const failAudits: KyselyPlugin = {
	transformQuery: (args) => {
		const node = args.node as {
			kind: string;
			into?: { table?: { identifier?: { name?: string } } };
		};
		if (
			node.kind === "InsertQueryNode" &&
			node.into?.table?.identifier?.name === "audit_events"
		) {
			throw new Error("audit insert failed");
		}
		return args.node;
	},
	transformResult: async (args) => args.result,
};
