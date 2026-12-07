import {
	captureMail,
	type MailTransportFactory,
	readNotifyFile,
	sendMail,
} from "./alerts.js";
import { OUTBOUND_DESTINATIONS } from "./outbound-fetch.js";

/**
 * Email to one person (SPEC.md sections 5.3 and 25.10) through the SMTP
 * server in the notification settings (ADR 0052). The caller checks the
 * site's account email switch first. Nothing here logs: the caller decides
 * what to record, and never the address or a link.
 */

export interface SiteMailDeps {
	notifyFile: string;
	proxyUrl?: string;
	/** Development only (MAIL_CAPTURE_FILE): append here instead of sending; SMTP is then not needed. */
	captureFile?: string;
	transportFactory?: MailTransportFactory;
}

export type SiteMailResult =
	| { ok: true }
	/** `no-smtp`: no server is set. `failed`: the server did not take it. */
	| { ok: false; reason: "no-smtp" | "failed" };

export async function sendSiteMail(
	deps: SiteMailDeps,
	to: string,
	message: { subject: string; text: string },
): Promise<SiteMailResult> {
	if (deps.captureFile) {
		await captureMail(deps.captureFile, { to, ...message });
		return { ok: true };
	}
	// Read now, so a change to the settings needs no restart (ADR 0052).
	const { smtp } = await readNotifyFile(deps.notifyFile);
	if (!smtp) return { ok: false, reason: "no-smtp" };
	const error = await sendMail(
		smtp,
		deps.proxyUrl,
		OUTBOUND_DESTINATIONS.accountEmail,
		{ to, ...message },
		deps.transportFactory,
	);
	return error ? { ok: false, reason: "failed" } : { ok: true };
}
