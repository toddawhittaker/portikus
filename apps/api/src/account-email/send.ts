import type { Database } from "@portikus/db";
import {
	type SiteMailDeps,
	type SiteMailResult,
	sendSiteMail,
} from "@portikus/observability";
import type { Kysely } from "kysely";
import type { ServerDeps } from "../deps.js";
import type { AccountMessage } from "./messages.js";

/**
 * Send one account email (SPEC.md section 5.3) through the SMTP server in
 * the notification settings (ADR 0052). It sends only when the site switch
 * is on, so SMTP set for alerts alone never emails students. Nothing here
 * logs: the caller decides what to record, and never the address or a link.
 */

export type AccountEmailResult =
	| SiteMailResult
	/** `disabled`: the switch is off. */
	| { ok: false; reason: "disabled" };

export interface AccountEmailDeps extends SiteMailDeps {
	db: Kysely<Database>;
}
/** The mail settings of a running server. */
export function accountEmailDeps(deps: ServerDeps): AccountEmailDeps {
	const { config } = deps;
	return {
		db: deps.db,
		notifyFile: config.NOTIFY_FILE,
		...(config.OUTBOUND_PROXY_URL ? { proxyUrl: config.OUTBOUND_PROXY_URL } : {}),
		...(config.MAIL_CAPTURE_FILE ? { captureFile: config.MAIL_CAPTURE_FILE } : {}),
	};
}

/** Whether the administrator turned account email on; a site with no settings row has it off. */
export async function accountEmailEnabled(db: Kysely<Database>): Promise<boolean> {
	const row = await db
		.selectFrom("settings")
		.select("account_email_enabled")
		.where("id", "=", 1)
		.executeTakeFirst();
	return row?.account_email_enabled ?? false;
}

export async function sendAccountEmail(
	deps: AccountEmailDeps,
	to: string,
	message: AccountMessage,
): Promise<AccountEmailResult> {
	if (!(await accountEmailEnabled(deps.db))) return { ok: false, reason: "disabled" };
	return sendSiteMail(deps, to, message);
}
