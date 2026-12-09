import { isDeepStrictEqual } from "node:util";
import { adminAlertGroups, type Database } from "@portikus/db";
import {
	type Alert,
	type AlertChannels,
	anyAlertChannel,
	type ChannelResult,
	errorMessage,
	type Logger,
	sendAlert,
} from "@portikus/observability";
import { type Kysely, sql } from "kysely";
import { startLoop } from "./loop.js";

/**
 * Push new warning and danger admin notifications off the site (STACK.md
 * section 15). The notification row is the alert; this loop only forwards.
 */

/** How often the worker looks for new admin notifications. */
const ALERT_FORWARD_SECONDS = 30;

/** An alert repeating within this long of its last sighting is the same episode. */
export const ALERT_QUIET_MS = 60 * 60_000;

/** At most this many alerts leave the site in any rolling hour. */
export const ALERTS_PER_HOUR = 10;

const HOUR_MS = 60 * 60_000;

/** How long an alert waits for the API's explanation before it is sent without one. */
export const TRIAGE_WAIT_MS = 60_000;
const TRIAGE_POLL_MS = 5_000;
// The rows of one alert are written together; an older alert with the same words is a different one.
const ALERT_ROWS_SPREAD_MS = 60_000;

/**
 * Flood control. The title is the alert's key: a key fires once, then stays
 * quiet while it keeps recurring, and fires again only after an hour without
 * it. Above ALERTS_PER_HOUR in a rolling hour, the rest are dropped.
 */
export class AlertGate {
	private readonly lastSeen = new Map<string, number>();
	private sent: number[] = [];

	/** Record a sighting of `key` at `now`; true when it may be sent. */
	admit(key: string, now: Date): boolean {
		const t = now.getTime();
		const seen = this.lastSeen.get(key);
		this.lastSeen.set(key, t);
		for (const [k, at] of this.lastSeen)
			if (t - at > ALERT_QUIET_MS) this.lastSeen.delete(k);
		if (seen !== undefined && t - seen <= ALERT_QUIET_MS) return false;
		this.sent = this.sent.filter((at) => t - at < HOUR_MS);
		if (this.sent.length >= ALERTS_PER_HOUR) return false;
		this.sent.push(t);
		return true;
	}
}

type Send = (alert: Alert, channels: AlertChannels) => Promise<ChannelResult[]>;

export interface AlertForwarderOptions {
	db: Kysely<Database>;
	logger: Logger;
	/** The channels as they are now; read at each tick, so a settings change needs no restart (ADR 0052). */
	loadChannels: () => Promise<AlertChannels>;
	/**
	 * The channels the operator set at install, which no administrator can
	 * change (SPEC.md section 20.3); kept alerts go to them as well. Read at
	 * each tick that has a kept alert to send. None when left out.
	 */
	loadOperatorChannels?: () => Promise<AlertChannels>;
	now?: () => Date;
	send?: Send;
	/** Waits between looks for an explanation; tests advance a fake clock. */
	sleep?: (ms: number) => Promise<void>;
}

/**
 * Build the tick that forwards admin notifications created since the last
 * tick. `notifyAdministrators` writes one row per administrator, so rows are
 * grouped and each alert is sent once. Notifications from before the worker
 * started are not sent; a restart may skip, never repeat, an old alert.
 *
 * Kept alerts (a staff change made with a key) are the exception (SPEC.md
 * section 20.3): they go to the install-time channels as well as the page's,
 * and every kept alert newer than the mark in `settings` is sent, so one
 * raised while the worker was down still goes. The mark moves only after a
 * send succeeds; until then the alert is sent again at each tick, and later
 * kept alerts wait behind it.
 */
export function createAlertForwarder(
	options: AlertForwarderOptions,
): () => Promise<void> {
	const { db, logger, loadChannels } = options;
	const now = options.now ?? (() => new Date());
	const send =
		options.send ??
		((alert: Alert, channels: AlertChannels) => sendAlert(channels, alert));
	const sleep =
		options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const loadOperatorChannels =
		options.loadOperatorChannels ?? (async () => NO_CHANNELS);
	const gate = new AlertGate();
	let since = now();
	// The kept alert whose page channels were already sent it in this run, while
	// the install-time ones are retried; a restart may send it to them again.
	let pageSentFor: string | null = null;

	/**
	 * The stored explanation, waiting up to TRIAGE_WAIT_MS from when the
	 * alert was raised. A read that fails gives null, so the alert still goes.
	 */
	async function awaitTriage(row: AlertRow, at: Date): Promise<string | null> {
		const deadline = at.getTime() + TRIAGE_WAIT_MS;
		try {
			for (;;) {
				const found = await triageOf(db, row, at);
				if (found !== null) return found;
				const left = deadline - now().getTime();
				if (left <= 0) return null;
				await sleep(Math.min(TRIAGE_POLL_MS, left));
			}
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "alert explanation could not be read");
			return null;
		}
	}

	/** Whether flood control lets the alert out. */
	function admitted(row: AlertRow): boolean {
		if (gate.admit(row.title, now())) return true;
		logger.info({ title: row.title }, "alert held back by flood control");
		return false;
	}

	/**
	 * Send one kept alert; true when it reached a channel it must reach: an
	 * install-time one when any is set, else a page one. With no channel set
	 * anywhere it is passed over, as other alerts are.
	 */
	async function sendKept(
		row: KeptRow,
		page: AlertChannels,
		operator: AlertChannels,
	): Promise<boolean> {
		const alert = alertOf(row, new Date(row.at));
		if (!anyAlertChannel(operator)) {
			if (!anyAlertChannel(page)) return true;
			return delivered(await sendOnce(send, alert, page, logger));
		}
		const reached = delivered(await sendOnce(send, alert, operator, logger));
		const key = `${row.mark}\n${row.title}\n${row.body}`;
		if (pageSentFor !== key) {
			await sendOnce(send, alert, pageOnly(page, operator), logger);
			pageSentFor = key;
		}
		return reached;
	}

	/** Send the kept alerts newer than the mark, oldest first, moving the mark past each that went. */
	async function forwardKept(page: AlertChannels): Promise<void> {
		const rows = await keptAlertsAfterMark(db);
		if (rows.length === 0) return;
		let operator: AlertChannels;
		try {
			operator = await loadOperatorChannels();
		} catch (e) {
			// The message names only the file, never its contents.
			logger.warn(
				{ error: errorMessage(e) },
				"install-time alert channels could not be read",
			);
			return;
		}
		for (const [i, row] of rows.entries()) {
			if (!(await sendKept(row, page, operator))) return;
			// Alerts written in one transaction share a time: the mark passes it once all have gone.
			if (rows[i + 1]?.mark === row.mark) continue;
			await db
				.updateTable("settings")
				.set({ alert_kept_forwarded_at: row.mark })
				.where("id", "=", 1)
				.execute();
		}
	}

	return async function tick(): Promise<void> {
		let channels: AlertChannels;
		try {
			channels = await loadChannels();
		} catch (e) {
			// The message names only the file, never its contents.
			logger.warn({ error: errorMessage(e) }, "alert settings could not be read");
			// `since` stays put, so these alerts go out once the file reads again.
			return;
		}
		await forwardKept(channels);
		const rows = await adminAlertsSince(db, since);
		// Rows read while no channel is set are passed over, never sent later.
		const live = anyAlertChannel(channels) ? channels : null;
		const explained = live === null ? null : explanationChannels(live);
		const waitFor =
			explained !== null && rows.length > 0 && (await forwardsTriage(db, logger))
				? explained
				: null;
		const waiting: [AlertRow, Alert][] = [];
		for (const row of rows) {
			const at = new Date(row.at);
			if (at > since) since = at;
			if (!live || !admitted(row)) continue;
			const alert = alertOf(row, at);
			if (waitFor === null) {
				await sendOnce(send, alert, live, logger);
				continue;
			}
			// The channels that never carry an explanation are not held for one.
			await sendOnce(send, alert, plainChannels(live), logger);
			waiting.push([row, alert]);
		}
		if (waitFor === null) return;
		for (const [row, alert] of waiting) {
			const triage = await awaitTriage(row, alert.at);
			const explained = triage === null ? alert : { ...alert, explanation: triage };
			await sendOnce(send, explained, waitFor, logger);
		}
	};
}

type AlertRow = Awaited<ReturnType<typeof adminAlertsSince>>[number];
type KeptRow = Awaited<ReturnType<typeof keptAlertsAfterMark>>[number];

const NO_CHANNELS: AlertChannels = {
	pushoverUserKey: "",
	pushoverAppToken: "",
	webhookUrl: "",
};

function alertOf(row: Pick<AlertRow, "title" | "body" | "tone">, at: Date): Alert {
	return {
		title: row.title,
		text: row.body,
		tone: row.tone === "danger" ? "danger" : "warning",
		at,
	};
}

/**
 * Whether administrators asked for explanations on email and Pushover
 * (SPEC.md section 20.4). The worker reads only these two switches and the
 * stored text; the API writes it, and the worker never calls a model.
 */
async function forwardsTriage(db: Kysely<Database>, logger: Logger): Promise<boolean> {
	try {
		const row = await db
			.selectFrom("ai_settings")
			.select(["triage_enabled", "triage_forward"])
			.executeTakeFirst();
		return row?.triage_enabled === true && row.triage_forward === true;
	} catch (e) {
		logger.warn(
			{ error: errorMessage(e) },
			"alert explanation switch could not be read",
		);
		return false;
	}
}

async function triageOf(
	db: Kysely<Database>,
	row: AlertRow,
	at: Date,
): Promise<string | null> {
	const found = await db
		.selectFrom("notifications")
		.select("triage")
		.where("site_alert", "=", true)
		.where("title", "=", row.title)
		.where("body", "=", row.body)
		.where("tone", "=", row.tone)
		.where("triage", "is not", null)
		.where("created_at", ">", new Date(at.getTime() - ALERT_ROWS_SPREAD_MS))
		.limit(1)
		.executeTakeFirst();
	return found?.triage ?? null;
}

/** Only email and Pushover carry the explanation; null when neither is set. */
function explanationChannels(channels: AlertChannels): AlertChannels | null {
	const picked: AlertChannels = {
		pushoverUserKey: channels.pushoverUserKey,
		pushoverAppToken: channels.pushoverAppToken,
		webhookUrl: "",
		email: channels.email ?? null,
		ntfy: null,
		teamsUrl: "",
		...(channels.proxyUrl !== undefined ? { proxyUrl: channels.proxyUrl } : {}),
	};
	return anyAlertChannel(picked) ? picked : null;
}

/** The page's channels that are not also install-time ones, so no channel gets a kept alert twice. */
function pageOnly(page: AlertChannels, operator: AlertChannels): AlertChannels {
	const samePushover =
		page.pushoverUserKey === operator.pushoverUserKey &&
		page.pushoverAppToken === operator.pushoverAppToken;
	return {
		pushoverUserKey: samePushover ? "" : page.pushoverUserKey,
		pushoverAppToken: samePushover ? "" : page.pushoverAppToken,
		webhookUrl: page.webhookUrl === operator.webhookUrl ? "" : page.webhookUrl,
		email: isDeepStrictEqual(page.email ?? null, operator.email ?? null)
			? null
			: page.email,
		ntfy: isDeepStrictEqual(page.ntfy ?? null, operator.ntfy ?? null)
			? null
			: page.ntfy,
		teamsUrl: page.teamsUrl === operator.teamsUrl ? "" : page.teamsUrl,
		...(page.proxyUrl !== undefined ? { proxyUrl: page.proxyUrl } : {}),
	};
}

/** The other channels, which are sent the alert as it is. */
function plainChannels(channels: AlertChannels): AlertChannels {
	return { ...channels, pushoverUserKey: "", pushoverAppToken: "", email: null };
}

/**
 * Warning and danger site alerts for administrators created after `since`
 * that are not kept, one row per distinct alert, oldest first.
 */
function adminAlertsSince(db: Kysely<Database>, since: Date) {
	return (
		adminAlertGroups(db)
			.where("notifications.kept", "=", false)
			// At the Date's precision, or the newest row stays newer than `since`.
			.where(
				sql<Date>`date_trunc('milliseconds', notifications.created_at)`,
				">",
				since,
			)
			.orderBy("at")
			.execute()
	);
}

/**
 * Kept site alerts for administrators newer than the mark in `settings`, one
 * row per distinct alert, oldest first. `mark` is the newest row's time at
 * full precision, as the mark stores it. With no settings row, none.
 */
function keptAlertsAfterMark(db: Kysely<Database>) {
	return adminAlertGroups(db)
		.select(sql<string>`max(notifications.created_at)::text`.as("mark"))
		.where("notifications.kept", "=", true)
		.where("notifications.created_at", ">", (eb) =>
			eb.selectFrom("settings").select("alert_kept_forwarded_at").where("id", "=", 1),
		)
		.orderBy("at")
		.orderBy("notifications.title")
		.orderBy("notifications.body")
		.execute();
}

/** Whether any channel took the alert. */
function delivered(results: ChannelResult[]): boolean {
	return results.some((result) => result.ok);
}

/**
 * Send one alert and log each channel's outcome; a failed send is logged,
 * never thrown. Returns each channel's outcome, none when the send threw.
 */
async function sendOnce(
	send: Send,
	alert: Alert,
	channels: AlertChannels,
	logger: Logger,
): Promise<ChannelResult[]> {
	if (!anyAlertChannel(channels)) return [];
	try {
		const results = await send(alert, channels);
		for (const result of results) {
			if (result.ok) logger.info({ channel: result.channel }, "alert sent");
			else
				logger.warn(
					{ channel: result.channel, error: result.error },
					"alert could not be sent",
				);
		}
		return results;
	} catch (e) {
		logger.warn({ error: errorMessage(e) }, "alert could not be sent");
		return [];
	}
}

/** Forward now and then every ALERT_FORWARD_SECONDS; returns a stop function. */
export function startAlertForwarding(options: AlertForwarderOptions): () => void {
	return startLoop(
		"alert forwarding",
		options.logger,
		createAlertForwarder(options),
		ALERT_FORWARD_SECONDS * 1000,
	);
}
