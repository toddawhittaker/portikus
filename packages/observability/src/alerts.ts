import { appendFile, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import {
	type AlertChannelResult,
	NOTIFY_FILE_OFF,
	NotifyFile,
	type NotifySmtp,
} from "@portikus/contracts";
import { createTransport } from "nodemailer";
import {
	createOutboundFetch,
	type HttpDestination,
	OUTBOUND_DESTINATIONS,
	type SmtpDestination,
} from "./outbound-fetch.js";

/**
 * Administrator alerts pushed off the site (STACK.md section 15). An alert is
 * an admin notification with tone warning or danger; each channel is one
 * plain function, and `sendAlert` tries every configured one.
 */

export type AlertTone = "warning" | "danger";

export interface Alert {
	title: string;
	text: string;
	tone: AlertTone;
	at: Date;
	/** The built-in AI's explanation; only email and Pushover carry it (SPEC.md section 20.4). */
	explanation?: string;
}

/** The alert text with its explanation, if any, under it. */
function withExplanation(text: string, explanation: string | undefined): string {
	return explanation === undefined ? text : `${text}\n\nAI explanation: ${explanation}`;
}

/** Empty strings mean the channel is off, as in the environment. */
export interface AlertChannels {
	pushoverUserKey: string;
	pushoverAppToken: string;
	webhookUrl: string;
	/** Alert email: the SMTP server and the explicit recipient list. */
	email?: { smtp: NotifySmtp; to: string[] } | null;
	/** An empty token means the topic needs none. */
	ntfy?: { url: string; token: string } | null;
	/** A Microsoft Teams Workflows webhook URL. */
	teamsUrl?: string;
	/** The egress proxy every send goes through; unset sends directly, for development. */
	proxyUrl?: string;
}

/**
 * The JSON body every webhook receives; a contract with whatever listens.
 * `text` alone is what Slack's incoming webhooks read.
 */
export interface AlertWebhookBody {
	text: string;
	title: string;
	tone: AlertTone;
	site: string;
	at: string;
}

/** `error` never holds a key, token, password or URL. */
export type ChannelResult = AlertChannelResult;

export const PUSHOVER_MESSAGES_URL = "https://api.pushover.net/1/messages.json";

/** Pushover refuses a longer message. */
export const PUSHOVER_MESSAGE_MAX = 1024;

/** `text` cut to `max` characters, with an ellipsis when cut; empty when `max` is below 1. */
function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	return max < 1 ? "" : `${text.slice(0, max - 1)}…`;
}

/**
 * The Pushover message within PUSHOVER_MESSAGE_MAX: the site always, then the
 * text, then the explanation, which is cut first and dropped when the text
 * alone fills the message.
 */
export function pushoverMessage(alert: Alert, site: string): string {
	const tail = `\n(${site})`;
	const room = PUSHOVER_MESSAGE_MAX - tail.length;
	const full = withExplanation(alert.text, alert.explanation);
	if (full.length <= room) return `${full}${tail}`;
	const head = withExplanation(alert.text, "");
	if (alert.explanation === undefined || head.length >= room)
		return `${cut(alert.text, room)}${tail}`;
	return `${head}${cut(alert.explanation, room - head.length)}${tail}`;
}

/**
 * The settings file (ADR 0052). A missing file reads as everything off; any
 * other failure names only the path, since the contents may hold secrets.
 */
export async function readNotifyFile(path: string): Promise<NotifyFile> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return NOTIFY_FILE_OFF;
		throw new Error(`cannot read ${path}`);
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`${path} is not valid JSON`);
	}
	const parsed = NotifyFile.safeParse(json);
	if (!parsed.success) {
		// Only the field paths: a Zod message can quote the rejected value.
		const fields = parsed.error.issues.map((i) => i.path.join(".") || "(top)");
		throw new Error(
			`${path} is not a valid settings file (${[...new Set(fields)].join(", ")})`,
		);
	}
	return parsed.data;
}

/** The channel settings from the settings file. */
export function alertChannelsFromNotifyFile(
	file: NotifyFile,
	proxyUrl?: string,
): AlertChannels {
	const { alerts, smtp } = file;
	return {
		pushoverUserKey: alerts.pushover?.userKey ?? "",
		pushoverAppToken: alerts.pushover?.appToken ?? "",
		webhookUrl: alerts.webhook?.url ?? "",
		email: alerts.email && smtp ? { smtp, to: alerts.email.to } : null,
		ntfy: alerts.ntfy,
		teamsUrl: alerts.teams?.url ?? "",
		proxyUrl,
	};
}

/** The channels in the settings file at `path`, read now, so a change needs no restart (ADR 0052). */
export async function readAlertChannels(
	path: string,
	proxyUrl?: string,
): Promise<AlertChannels> {
	return alertChannelsFromNotifyFile(await readNotifyFile(path), proxyUrl);
}

export function pushoverConfigured(channels: AlertChannels): boolean {
	return channels.pushoverUserKey !== "" && channels.pushoverAppToken !== "";
}

export function anyAlertChannel(channels: AlertChannels): boolean {
	return (
		pushoverConfigured(channels) ||
		channels.webhookUrl !== "" ||
		Boolean(channels.email) ||
		Boolean(channels.ntfy) ||
		Boolean(channels.teamsUrl)
	);
}

/** Which site sent the alert; the host name is what an operator recognises. */
export function alertSite(): string {
	return hostname();
}

export function webhookBody(alert: Alert, site: string): AlertWebhookBody {
	return {
		text: `${alert.title}\n${alert.text}`,
		title: alert.title,
		tone: alert.tone,
		site,
		at: alert.at.toISOString(),
	};
}

/**
 * One POST to the destination through the proxy, with the row's timeout and
 * size limit. Returns a message that cannot carry the URL or a secret.
 */
async function post(
	proxyUrl: string | undefined,
	destination: HttpDestination,
	url: string,
	init: RequestInit,
): Promise<string | null> {
	try {
		const res = await createOutboundFetch(proxyUrl, destination)(url, init);
		// Read, not cancelled: cancelling the proxied body leaves Node's stream
		// adapter enqueueing into a closed stream, an uncaught exception.
		await res.arrayBuffer();
		return res.ok ? null : `HTTP ${res.status}`;
	} catch (e) {
		return e instanceof Error && e.name === "TimeoutError"
			? "timed out"
			: "unreachable";
	}
}

export async function sendPushover(
	channels: AlertChannels,
	alert: Alert,
	site: string,
	url: string = PUSHOVER_MESSAGES_URL,
): Promise<ChannelResult> {
	const form = new URLSearchParams({
		token: channels.pushoverAppToken,
		user: channels.pushoverUserKey,
		title: alert.title,
		message: pushoverMessage(alert, site),
		// High priority skips the recipient's quiet hours.
		priority: alert.tone === "danger" ? "1" : "0",
		timestamp: String(Math.floor(alert.at.getTime() / 1000)),
	});
	// The proxied fetch sends the body as a string, so the type is set here.
	const error = await post(
		channels.proxyUrl,
		OUTBOUND_DESTINATIONS.alertPushover,
		url,
		{
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: form.toString(),
		},
	);
	return error
		? { channel: "pushover", ok: false, error }
		: { channel: "pushover", ok: true };
}

export async function sendWebhook(
	channels: AlertChannels,
	alert: Alert,
	site: string,
): Promise<ChannelResult> {
	const error = await post(
		channels.proxyUrl,
		OUTBOUND_DESTINATIONS.alertWebhook,
		channels.webhookUrl,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(webhookBody(alert, site)),
		},
	);
	return error
		? { channel: "webhook", ok: false, error }
		: { channel: "webhook", ok: true };
}

/** The nodemailer call, injectable so tests need no SMTP server. */
export type MailTransportFactory = typeof createTransport;

/** SMTP error codes from nodemailer, mapped to text that cannot carry server replies. */
function mailError(e: unknown): string {
	const code = (e as { code?: unknown }).code;
	switch (code) {
		case "EAUTH":
			return "authentication failed";
		case "ETLS":
		case "EREQUIRETLS":
			return "TLS failed";
		case "ETIMEDOUT":
			return "timed out";
		case "EENVELOPE":
		case "EMESSAGE":
			return "rejected";
		default:
			return "unreachable";
	}
}

/** One plain-text message; the sender is always the SMTP block's `from`. */
export interface MailMessage {
	to: string | string[];
	subject: string;
	text: string;
	priority?: "high" | "normal";
}

/**
 * Send one message through the SMTP server with TLS required (ADR 0052).
 * Returns null when sent, or an error that cannot carry a server reply.
 */
export async function sendMail(
	smtp: NotifySmtp,
	proxyUrl: string | undefined,
	destination: SmtpDestination,
	message: MailMessage,
	transportFactory: MailTransportFactory = createTransport,
): Promise<string | null> {
	// 465 starts in TLS, 587 must upgrade with STARTTLS.
	let transport: ReturnType<MailTransportFactory> | null = null;
	try {
		transport = transportFactory({
			host: smtp.host,
			port: smtp.port,
			secure: smtp.port === 465,
			requireTLS: true,
			tls: { rejectUnauthorized: true, servername: smtp.host },
			auth:
				smtp.username === "" ? undefined : { user: smtp.username, pass: smtp.password },
			proxy: proxyUrl,
			connectionTimeout: destination.timeoutMs,
			greetingTimeout: destination.timeoutMs,
			socketTimeout: destination.timeoutMs,
			logger: false,
			debug: false,
		});
		await transport.sendMail({ from: smtp.from, ...message });
		return null;
	} catch (e) {
		return mailError(e);
	} finally {
		transport?.close();
	}
}

/**
 * Development only: append the message as one JSON line to `path` instead
 * of sending it, so the e2e run can read the link (the API config refuses
 * the setting in production).
 */
export async function captureMail(path: string, message: MailMessage): Promise<void> {
	const transport = createTransport({ jsonTransport: true });
	const info = await transport.sendMail({ from: "portikus@localhost", ...message });
	await appendFile(path, `${info.message}\n`, { mode: 0o600 });
}

export async function sendEmail(
	channels: AlertChannels,
	alert: Alert,
	site: string,
	transportFactory: MailTransportFactory = createTransport,
): Promise<ChannelResult> {
	const email = channels.email;
	if (!email) return { channel: "email", ok: false, error: "not configured" };
	const error = await sendMail(
		email.smtp,
		channels.proxyUrl,
		OUTBOUND_DESTINATIONS.alertEmail,
		{
			to: email.to,
			subject: alert.title,
			text: `${withExplanation(alert.text, alert.explanation)}\n\n(${site}, ${alert.at.toISOString()})`,
			priority: alert.tone === "danger" ? "high" : "normal",
		},
		transportFactory,
	);
	return error
		? { channel: "email", ok: false, error }
		: { channel: "email", ok: true };
}

export async function sendNtfy(
	channels: AlertChannels,
	alert: Alert,
	site: string,
): Promise<ChannelResult> {
	const ntfy = channels.ntfy;
	if (!ntfy) return { channel: "ntfy", ok: false, error: "not configured" };
	const headers: Record<string, string> = {
		"content-type": "text/plain; charset=utf-8",
		// Header values must be Latin-1; ntfy reads RFC 2047 encoded words.
		title: `=?UTF-8?B?${Buffer.from(alert.title).toString("base64")}?=`,
		priority: alert.tone === "danger" ? "5" : "4",
		tags: alert.tone === "danger" ? "rotating_light" : "warning",
	};
	if (ntfy.token !== "") headers.authorization = `Bearer ${ntfy.token}`;
	const error = await post(
		channels.proxyUrl,
		OUTBOUND_DESTINATIONS.alertNtfy,
		ntfy.url,
		{
			method: "POST",
			headers,
			body: `${alert.text}\n(${site})`,
		},
	);
	return error ? { channel: "ntfy", ok: false, error } : { channel: "ntfy", ok: true };
}

/** A Teams Workflows message holding one Adaptive Card. */
export function teamsBody(alert: Alert, site: string): unknown {
	return {
		type: "message",
		attachments: [
			{
				contentType: "application/vnd.microsoft.card.adaptive",
				content: {
					$schema: "http://adaptivecards.io/schemas/adaptive-card.json",
					type: "AdaptiveCard",
					version: "1.4",
					body: [
						{
							type: "TextBlock",
							text: alert.title,
							weight: "Bolder",
							size: "Medium",
							color: alert.tone === "danger" ? "Attention" : "Warning",
							wrap: true,
						},
						{ type: "TextBlock", text: alert.text, wrap: true },
						{
							type: "TextBlock",
							text: `${site}, ${alert.at.toISOString()}`,
							isSubtle: true,
							size: "Small",
							wrap: true,
						},
					],
				},
			},
		],
	};
}

export async function sendTeams(
	channels: AlertChannels,
	alert: Alert,
	site: string,
): Promise<ChannelResult> {
	const url = channels.teamsUrl ?? "";
	if (url === "") return { channel: "teams", ok: false, error: "not configured" };
	const error = await post(channels.proxyUrl, OUTBOUND_DESTINATIONS.alertWebhook, url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(teamsBody(alert, site)),
	});
	return error
		? { channel: "teams", ok: false, error }
		: { channel: "teams", ok: true };
}

/** Send to every configured channel; an empty result means none is set. */
export async function sendAlert(
	channels: AlertChannels,
	alert: Alert,
	site: string = alertSite(),
	pushoverUrl: string = PUSHOVER_MESSAGES_URL,
	transportFactory: MailTransportFactory = createTransport,
): Promise<ChannelResult[]> {
	const results: ChannelResult[] = [];
	if (pushoverConfigured(channels))
		results.push(await sendPushover(channels, alert, site, pushoverUrl));
	if (channels.webhookUrl !== "")
		results.push(await sendWebhook(channels, alert, site));
	if (channels.email)
		results.push(await sendEmail(channels, alert, site, transportFactory));
	if (channels.ntfy) results.push(await sendNtfy(channels, alert, site));
	if (channels.teamsUrl) results.push(await sendTeams(channels, alert, site));
	return results;
}
