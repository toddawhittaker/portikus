import { type Database, notifyAdministrators } from "@portikus/db";
import type { FastifyRequest } from "fastify";
import type { Kysely } from "kysely";

/** The title of every key staff-change alert. */
export const KEY_STAFF_CHANGE_TITLE = "A staff change was made with an API key";

/** What a key changed, worded to follow the key's name: "granted the administrator role to", and whom. */
export interface StaffChange {
	action: string;
	target: string;
}

/**
 * Raise the alert for a staff-authority change made with an API key or
 * through MCP (SPEC.md sections 20.3 and 20.4): one kept site alert naming
 * the key, the action and the target, which the worker forwards at once and
 * no administrator can delete. A change made in a browser raises none. Run
 * it in the change's own transaction, so the alert commits with the change.
 */
export async function alertKeyStaffChange(
	db: Kysely<Database>,
	request: FastifyRequest,
	change: StaffChange,
): Promise<void> {
	const keyId = request.apiKey?.id;
	if (!keyId) return;
	const key = await db
		.selectFrom("api_keys")
		.select(["name", "display_prefix"])
		.where("id", "=", keyId)
		.executeTakeFirstOrThrow();
	await notifyAdministrators(
		db,
		{
			tone: "danger",
			title: KEY_STAFF_CHANGE_TITLE,
			body: `The API key "${key.name}" (${key.display_prefix}) ${change.action} ${change.target}. If nobody meant this, revoke the key and undo the change.`,
		},
		{ kept: true },
	);
}

/** How an alert names an account: its display name, and its email when it has one. */
export async function accountLabel(
	db: Kysely<Database>,
	userId: string,
): Promise<string> {
	const user = await db
		.selectFrom("users")
		.select(["display_name", "email"])
		.where("id", "=", userId)
		.executeTakeFirst();
	if (!user) return "an account";
	return user.email ? `${user.display_name} (${user.email})` : user.display_name;
}
