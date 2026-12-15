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
 * A row's time is when its transaction began, so a row that commits late can
 * carry a time before rows already read. Each tick looks back this far.
 */
const LATE_COMMIT_MS = 5 * 60_000;

/**
 * A kept alert that no required channel has taken after this many ticks
 * (ten minutes at ALERT_FORWARD_SECONDS) is given up, so a channel that
 * refuses it for good is not sent it every 30 seconds for ever.
 */
export const KEPT_ALERT_TRIES = 20;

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
 * section 20.3): every kept row not yet marked as forwarded is sent, so one
 * raised while the worker was down still goes. The page's channels get each
 * one once per run. The install-time channels get it at each tick until one
 * takes it (or, with none set, until a page channel does), then the rows are
 * marked; after KEPT_ALERT_TRIES failed ticks it is marked and given up.
 * One alert that fails never holds back another.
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
	const started = now();
	let since = started;
	// Rows already handled within the look-back, with the time of their alert.
	const handled = new Map<string, number>();
	// Kept alerts the page's channels were sent in this run, with whether one
	// took it; a restart may send them to those channels again.
	const pageSent = new Map<string, boolean>();
	// Failed ticks of each kept alert not yet marked, in this run.
	const keptFailures = new Map<string, number>();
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
	 * anywhere it is passed over, as other alerts are. `operator` is null when
	 * the install-time file could not be read: only the page's channels are
	 * sent it then, and it is not done. `page` is null when the page's file
	 * could not be read: only the install-time channels are sent it then, and
	 * with none set there it waits for the page's file.
	 */
	async function sendKept(
		row: KeptRow,
		key: string,
		page: AlertChannels | null,
		operator: AlertChannels | null,
	): Promise<boolean> {
		const alert = alertOf(row, new Date(row.at));
		if (operator !== null && !anyAlertChannel(operator)) {
			if (page === null) return false;
			if (!anyAlertChannel(page) || pageSent.get(key) === true) return true;
			const took = delivered(await sendOnce(send, alert, page, logger));
			pageSent.set(key, took);
			return took;
		}
		const reached =
			operator !== null && delivered(await sendOnce(send, alert, operator, logger));
		if (page !== null && !pageSent.has(key)) {
			const targets = operator === null ? page : pageOnly(page, operator);
			pageSent.set(key, delivered(await sendOnce(send, alert, targets, logger)));
		}
		return reached;
	}

	/** Mark the alert's rows as forwarded and forget what this run kept about it. */
	async function markKept(row: KeptRow, key: string): Promise<void> {
		await db
			.updateTable("notifications")
			.set({ forwarded_to_operator_at: sql<string>`now()` })
			.where("id", "in", row.ids)
			.execute();
		pageSent.delete(key);
		keptFailures.delete(key);
	}

	/** Send each kept alert not yet marked, oldest first; one that fails holds back no other. */
	async function forwardKept(page: AlertChannels | null): Promise<void> {
		const rows = await keptAlertsUnforwarded(db);
		if (rows.length === 0) return;
		let operator: AlertChannels | null;
		try {
			operator = await loadOperatorChannels();
		} catch (e) {
			// The message names only the file, never its contents.
			logger.warn(
				{ error: errorMessage(e) },
				"install-time alert channels could not be read",
			);
			operator = null;
		}
		for (const row of rows) {
			const key = row.ids.join(",");
			if (await sendKept(row, key, page, operator)) {
				await markKept(row, key);
				continue;
			}
			// A tick that could not read the install-time file tried no send there,
			// nor did one with no install-time channel and no page file to turn to.
			if (operator === null || (page === null && !anyAlertChannel(operator))) continue;
			const failures = (keptFailures.get(key) ?? 0) + 1;
			keptFailures.set(key, failures);
			if (failures < KEPT_ALERT_TRIES) continue;
			await markKept(row, key);
			logger.warn(
				{ notification: row.ids[0], tone: row.tone, tries: failures },
				"kept alert given up: no install-time channel took it",
			);
		}
	}

	/**
	 * Admin alerts with a row not yet handled, looking back LATE_COMMIT_MS
	 * past the newest one read, but never before the worker started.
	 */
	async function unhandledAlerts(): Promise<AlertRow[]> {
		const from = Math.max(started.getTime(), since.getTime() - LATE_COMMIT_MS);
		for (const [id, at] of handled) if (at <= from) handled.delete(id);
		return (await adminAlertsSince(db, new Date(from))).filter((row) => {
			const fresh = row.ids.some((id) => !handled.has(id));
			for (const id of row.ids) handled.set(id, new Date(row.at).getTime());
			return fresh;
		});
	}

	return async function tick(): Promise<void> {
		let channels: AlertChannels;
		try {
			channels = await loadChannels();
		} catch (e) {
			// The message names only the file, never its contents.
			logger.warn({ error: errorMessage(e) }, "alert settings could not be read");
			// Kept alerts still go to the install-time channels (SPEC.md section 20.3).
			await forwardKept(null);
			// `since` stays put, so the other alerts go out once the file reads again.
			return;
		}
		await forwardKept(channels);
		const rows = await unhandledAlerts();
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
type KeptRow = Awaited<ReturnType<typeof keptAlertsUnforwarded>>[number];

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
 * that are not kept, one row per distinct alert with the ids of its rows,
 * oldest first.
 */
function adminAlertsSince(db: Kysely<Database>, since: Date) {
	return (
		adminAlertGroups(db)
			.select(sql<string[]>`array_agg(notifications.id::text)`.as("ids"))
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
 * Kept site alerts for administrators with rows not yet marked as
 * forwarded, one row per distinct alert with the ids of its unmarked rows,
 * oldest first. Marking only those ids leaves a row that commits after this
 * read for the next tick.
 */
function keptAlertsUnforwarded(db: Kysely<Database>) {
	return adminAlertGroups(db)
		.select(
			sql<string[]>`array_agg(notifications.id::text order by notifications.id)`.as(
				"ids",
			),
		)
		.where("notifications.kept", "=", true)
		.where("notifications.forwarded_to_operator_at", "is", null)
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
