import { randomUUID } from "node:crypto";
import { requireRole, requireUser } from "@portikus/auth";
import {
	type AdminNotifications,
	type AlertChannelKind,
	isJobActive,
	NOTIFY_FILE_OFF,
	NOTIFY_JOB_STALE_MS,
	NotificationSettingsUpdate,
	type NotifyJobRequestFile,
	notificationSettingsView,
	TestAlertRequest,
	type TestAlertResponse,
	TestSiteAlertRequest,
	type TestSiteAlertResponse,
} from "@portikus/contracts";
import { notifyAdministrators, recordAudit } from "@portikus/db";
import {
	type AlertChannels,
	alertChannelsFromNotifyFile,
	errorMessage,
	readNotifyFile,
	sendAlert,
} from "@portikus/observability";
import type { FastifyInstance, FastifyReply } from "fastify";
import { allJobs, changeSummary, channelsLeaving, queuedView } from "../alerts/jobs.js";
import type { ServerDeps } from "../deps.js";
import { parseFieldsOr400, parseOr400, sendError, sendNoStoreError } from "../http.js";
import { currentJob, submitRootJob, type WriteLock } from "../job-files.js";
import { testAlertLimit, testSiteAlertLimit } from "../rate-limit.js";

const adminOnly = { preHandler: requireRole("administrator") };
const BUSY_MESSAGE = "A notification settings change is already waiting or running.";
const UNREADABLE_MESSAGE = "The notification settings file cannot be read.";

/** Only the named kinds of `channels`. */
function onlyChannels(
	channels: AlertChannels,
	kinds: AlertChannelKind[],
): AlertChannels {
	return {
		pushoverUserKey: kinds.includes("pushover") ? channels.pushoverUserKey : "",
		pushoverAppToken: kinds.includes("pushover") ? channels.pushoverAppToken : "",
		webhookUrl: kinds.includes("webhook") ? channels.webhookUrl : "",
		email: kinds.includes("email") ? channels.email : null,
		ntfy: kinds.includes("ntfy") ? channels.ntfy : null,
		teamsUrl: kinds.includes("teams") ? channels.teamsUrl : "",
		proxyUrl: channels.proxyUrl,
	};
}

/**
 * The Notifications section of the Settings tab (ADR 0052, STACK.md section
 * 15). Settings live in NOTIFY_FILE, owned by root; the API reads it and
 * writes nothing but a request file into ALERTS_JOBS_DIR for the root
 * alerts job. Secrets travel only in that file and never come back out.
 * With ALERTS_JOBS_DIR unset the settings routes are 404.
 */
export function registerAdminAlertRoutes(
	app: FastifyInstance,
	{ db, config, logger }: ServerDeps,
): void {
	const jobsDir = config.ALERTS_JOBS_DIR;
	const testLimit = testAlertLimit();
	const siteTestLimit = testSiteAlertLimit();
	const lock: WriteLock = { held: false };

	/** The file now, or null after answering 500; the error names only the path. */
	async function readSettings(reply: FastifyReply) {
		try {
			return await readNotifyFile(config.NOTIFY_FILE);
		} catch (e) {
			logger.error({ error: errorMessage(e) }, "notification settings unreadable");
			sendNoStoreError(reply, 500, "INTERNAL", UNREADABLE_MESSAGE);
			return null;
		}
	}

	app.get("/admin/notifications", adminOnly, async (_request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		// A broken file must not hide the form whose save repairs it.
		let file = NOTIFY_FILE_OFF;
		let storedFileUnreadable = false;
		try {
			file = await readNotifyFile(config.NOTIFY_FILE);
		} catch {
			// A parse error can quote the file, so only its path is logged.
			logger.error({ path: config.NOTIFY_FILE }, "notification settings unreadable");
			storedFileUnreadable = true;
		}
		const out: AdminNotifications = {
			settings: notificationSettingsView(file),
			job: currentJob(await allJobs(jobsDir), NOTIFY_JOB_STALE_MS),
			storedFileUnreadable,
		};
		return reply.header("cache-control", "no-store").send(out);
	});

	app.put("/admin/notifications", adminOnly, async (request, reply) => {
		if (!jobsDir) return sendError(reply, 404, "NOT_FOUND", "Not found.");
		const admin = requireUser(request);
		const update = parseFieldsOr400(
			NotificationSettingsUpdate,
			request.body ?? {},
			reply,
		);
		if (!update) return reply;
		const busy = () => sendError(reply, 409, "NOTIFY_JOB_BUSY", BUSY_MESSAGE);
		return submitRootJob({
			db,
			dir: jobsDir,
			lock,
			locked: busy,
			queue: {
				jobs: () => allJobs(jobsDir),
				staleMs: NOTIFY_JOB_STALE_MS,
				busy: (jobs) =>
					jobs.some((j) => isJobActive(j, NOTIFY_JOB_STALE_MS))
						? { stop: busy() }
						: null,
			},
			prepare: async () => {
				// A broken file must not block the save that repairs it.
				const current = await readNotifyFile(config.NOTIFY_FILE).catch((e) => {
					logger.error(
						{ error: errorMessage(e) },
						"notification settings unreadable; saving over them",
					);
					return NOTIFY_FILE_OFF;
				});
				const file: NotifyJobRequestFile = {
					id: randomUUID(),
					requestedAt: new Date().toISOString(),
					requestedBy: admin.id,
					settings: update,
				};
				const summary = changeSummary(notificationSettingsView(current), update);
				const metadata = { job: file.id, ...summary };
				return {
					file,
					// Owner-only, because it may hold secrets.
					mode: 0o600,
					// The job's status says how it ended.
					audit: {
						actor: `user:${admin.id}`,
						target: file.id,
						action: "settings.notifications_updated",
						result: "requested",
						metadata,
					},
					failedMetadata: metadata,
					logFailedAudit: (e) =>
						logger.error(
							{ err: e },
							"could not audit a failed notification settings request",
						),
					current,
					summary,
					notice: {
						title: `Notification settings change requested by ${admin.displayName} (job ${file.id.slice(0, 8)})`,
						text: `Changed: ${summary.changed.join(", ") || "nothing"}. Alert hosts: ${summary.hosts.join(", ") || "none"}. Root-shell alert: ${summary.rootShellOpenedAlert ? "on" : "off"}.`,
					},
				};
			},
			// Straight to the old target of each channel this change turns off or
			// re-targets, so it still hears of the change; the worker reaches every
			// channel on afterwards (ADR 0052). Best effort: it never holds up the save.
			afterAudit: ({ current, summary, notice }) => {
				const leaving = channelsLeaving(summary);
				if (leaving.length === 0) return;
				void sendAlert(
					onlyChannels(
						alertChannelsFromNotifyFile(current, config.OUTBOUND_PROXY_URL),
						leaving,
					),
					{ ...notice, tone: "warning", at: new Date() },
				)
					.then((results) => {
						for (const r of results)
							if (!r.ok)
								logger.warn(
									{ channel: r.channel, error: r.error },
									"change alert could not be sent",
								);
					})
					.catch((e) =>
						logger.warn({ error: errorMessage(e) }, "change alert could not be sent"),
					);
			},
			done: async ({ file, notice }) => {
				// The job id in the title keeps the worker's flood control from hiding a second change.
				await notifyAdministrators(db, {
					tone: "warning",
					title: notice.title,
					body: notice.text,
				});
				return reply.status(202).send(queuedView(file.id, file.requestedAt));
			},
		});
	});

	/**
	 * Send one alert straight to one configured channel, or to all of them,
	 * so an administrator can check delivery. It writes no notification, so
	 * the worker's forwarder never repeats it.
	 */
	app.post(
		"/admin/alerts/test",
		{ preHandler: [requireRole("administrator"), testLimit] },
		async (request, reply) => {
			const admin = requireUser(request);
			const body = parseOr400(
				TestAlertRequest,
				request.body ?? {},
				reply,
				"Unknown alert channel.",
			);
			if (!body) return reply;
			const file = await readSettings(reply);
			if (!file) return;
			const all = alertChannelsFromNotifyFile(file, config.OUTBOUND_PROXY_URL);
			const channels = body.channel ? onlyChannels(all, [body.channel]) : all;
			const results = await sendAlert(channels, {
				title: "Test alert from Portikus",
				text: "An administrator sent this from the admin page to check alert delivery.",
				tone: "warning",
				at: new Date(),
			});
			for (const r of results)
				logger.info(
					{ channel: r.channel, ok: r.ok, error: r.error },
					"test alert sent",
				);
			await recordAudit(db, {
				actor: `user:${admin.id}`,
				target: body.channel ?? "all",
				action: "settings.alert_tested",
				result: results.every((r) => r.ok) ? "ok" : "failed",
				metadata: { results: results.map((r) => ({ channel: r.channel, ok: r.ok })) },
			});
			const out: TestAlertResponse = { results };
			return reply.header("cache-control", "no-store").send(out);
		},
	);
	/**
	 * Write one test alert as a real site alert (SPEC.md section 20.5), so
	 * the worker forwards it to the channels and triage explains it when
	 * Explain alerts is on. It has its own, lower limit, because each test uses
	 * one of the worker's hourly forwarding slots and one of the day's
	 * explanation attempts.
	 */
	app.post(
		"/admin/alerts/test-site-alert",
		{ preHandler: [requireRole("administrator"), siteTestLimit] },
		async (request, reply) => {
			const admin = requireUser(request);
			const body = parseOr400(TestSiteAlertRequest, request.body ?? {}, reply);
			if (!body) return reply;
			// To the millisecond, so neither the forwarder's flood control nor triage's
			// per-title limit hides a second test; both key on the title.
			const title = `Test site alert sent at ${new Date().toISOString().slice(11, 23)} UTC`;
			await notifyAdministrators(db, {
				tone: "warning",
				title,
				body: "An administrator sent this from the AI settings page to try alert explanations. Nothing is wrong.",
			});
			await recordAudit(db, {
				actor: `user:${admin.id}`,
				target: "site_alert",
				action: "settings.alert_tested",
				result: "ok",
				metadata: { kind: "site_alert", title },
			});
			const out: TestSiteAlertResponse = { title };
			return reply.header("cache-control", "no-store").send(out);
		},
	);
}
