import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NOTIFY_FILE_OFF, type NotifyFile } from "@portikus/contracts";
import { notifyAdministrators, recordNotification } from "@portikus/db";
import { hasTestDb, insertTestUser } from "@portikus/db/testing";
import {
	type Alert,
	type AlertChannels,
	readAlertChannels,
} from "@portikus/observability";
import { collectingLogger } from "@portikus/observability/testing";
import { sql } from "kysely";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	ALERT_QUIET_MS,
	ALERTS_PER_HOUR,
	AlertGate,
	createAlertForwarder,
	KEPT_ALERT_TRIES,
	TRIAGE_WAIT_MS,
} from "./alerts.js";
import { useTestDb } from "./test-db.js";

const T0 = new Date("2026-10-04T12:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

describe("flood control", () => {
	test("the same key fires once while it keeps recurring", () => {
		const gate = new AlertGate();
		expect(gate.admit("disk", T0)).toBe(true);
		expect(gate.admit("disk", at(10 * 60_000))).toBe(false);
		// Still recurring: each sighting extends the quiet period.
		expect(gate.admit("disk", at(10 * 60_000 + ALERT_QUIET_MS))).toBe(false);
		expect(gate.admit("other", at(1000))).toBe(true);
	});

	test("a key fires again after an hour without it", () => {
		const gate = new AlertGate();
		expect(gate.admit("disk", T0)).toBe(true);
		expect(gate.admit("disk", at(ALERT_QUIET_MS + 1))).toBe(true);
	});

	test("no more than the hourly cap leave in a rolling hour", () => {
		const gate = new AlertGate();
		for (let i = 0; i < ALERTS_PER_HOUR; i++)
			expect(gate.admit(`k${i}`, at(i))).toBe(true);
		expect(gate.admit("one-too-many", at(ALERTS_PER_HOUR))).toBe(false);
		expect(gate.admit("an-hour-later", at(60 * 60_000 + 1))).toBe(true);
	});
});

const skip = !hasTestDb();
const tdb = useTestDb();
const channels: AlertChannels = {
	pushoverUserKey: "",
	pushoverAppToken: "",
	webhookUrl: "http://127.0.0.1:1/hook",
};

beforeEach(async () => {
	if (skip) return;
	// The worker seeds this row at start; the kept-alert mark lives in it.
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 30 })
		.execute();
});

describe.skipIf(skip)("forwarding", () => {
	test("sends each new warning or danger admin notification once", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		await insertTestUser(tdb.db, { role: "administrator" });
		const student = await insertTestUser(tdb.db);
		const sent: Alert[] = [];
		const { logger } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(Date.now() - 1000),
			send: async (alert) => {
				sent.push(alert);
				return [{ channel: "webhook", ok: true }];
			},
		});
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await notifyAdministrators(tdb.db, { tone: "neutral", title: "Info", body: "b" });
		await tdb.db
			.insertInto("notifications")
			.values({ user_id: student, tone: "danger", title: "Student only", body: "" })
			.execute();
		await tick();
		await tick();
		expect(sent.map((a) => [a.tone, a.title, a.text])).toEqual([
			["danger", "Down", "b"],
		]);
	});

	// SPEC.md section 24.12: only site conditions leave the site.
	test("a personal notice to an administrator is not forwarded", async () => {
		const admin = await insertTestUser(tdb.db, { role: "administrator" });
		const sent: Alert[] = [];
		const { logger } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(Date.now() - 1000),
			send: async (alert) => {
				sent.push(alert);
				return [{ channel: "webhook", ok: true }];
			},
		});
		await recordNotification(
			tdb.db,
			admin,
			{ tone: "warning", title: "An administrator reset your password", body: "b" },
			{ kept: true },
		);
		await recordNotification(tdb.db, admin, {
			tone: "danger",
			title: "Your home folder was not replaced",
			body: "b",
		});
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Disk", body: "b" });
		await tick();
		expect(sent.map((a) => a.title)).toEqual(["Disk"]);
	});

	// PostgreSQL keeps microseconds and a Date only milliseconds, so a row's
	// own time must not make it newer than the tick that already read it.
	test("a row with sub-millisecond time is read once, not on every tick", async () => {
		const admin = await insertTestUser(tdb.db, { role: "administrator" });
		const { logger, lines } = collectingLogger();
		let calls = 0;
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(Date.now() - 1000),
			send: async () => {
				calls++;
				return [{ channel: "webhook", ok: true }];
			},
		});
		await tdb.db
			.insertInto("notifications")
			.values({
				user_id: admin,
				tone: "warning",
				title: "Reboot",
				body: "b",
				site_alert: true,
				created_at: sql<string>`date_trunc('milliseconds', clock_timestamp()) + interval '500 microseconds'`,
			})
			.execute();
		await tick();
		await tick();
		await tick();
		expect(calls).toBe(1);
		expect(JSON.stringify(lines)).not.toContain("held back by flood control");
	});

	test("an alert that commits after a newer one was sent is still sent, once", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		const sent: string[] = [];
		const { logger } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(Date.now() - 60_000),
			send: async (alert) => {
				sent.push(alert.title);
				return [{ channel: "webhook", ok: true }];
			},
		});
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Newer", body: "b" });
		await tick();
		// A transaction that began earlier commits now: its row carries the earlier start time.
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Older", body: "b" });
		await sql`update notifications set created_at = created_at - interval '20 seconds'
			where title = 'Older'`.execute(tdb.db);
		await tick();
		await tick();
		expect(sent).toEqual(["Newer", "Older"]);
	});

	test("an alert from before the worker started is still not sent", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Before", body: "b" });
		await sql`update notifications set created_at = created_at - interval '10 seconds'`.execute(
			tdb.db,
		);
		const sent: string[] = [];
		const { logger } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(Date.now() - 1000),
			send: async (alert) => {
				sent.push(alert.title);
				return [{ channel: "webhook", ok: true }];
			},
		});
		await tick();
		expect(sent).toEqual([]);
	});

	test("does nothing when no channel is configured", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		let calls = 0;
		const { logger } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => ({ ...channels, webhookUrl: "" }),
			now: () => new Date(Date.now() - 1000),
			send: async () => {
				calls++;
				return [];
			},
		});
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await tick();
		expect(calls).toBe(0);
	});

	test("a failed send is logged without the webhook URL", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		const { logger, lines } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(Date.now() - 1000),
		});
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Disk", body: "b" });
		await tick();
		const text = JSON.stringify(lines);
		expect(text).toContain("alert could not be sent");
		expect(text).not.toContain("/hook");
	});

	describe("reading notify.json (ADR 0052)", () => {
		let dir = "";
		let path = "";
		beforeEach(async () => {
			dir = await mkdtemp(join(tmpdir(), "worker-notify-"));
			path = join(dir, "notify.json");
		});
		afterEach(async () => {
			await rm(dir, { recursive: true, force: true });
		});

		const withWebhook: NotifyFile = {
			...NOTIFY_FILE_OFF,
			alerts: {
				...NOTIFY_FILE_OFF.alerts,
				webhook: { url: "https://hooks.example.com/services/s3cret" },
			},
		};

		function forwarder(sent: [Alert, AlertChannels][]) {
			const { logger, lines } = collectingLogger();
			const tick = createAlertForwarder({
				db: tdb.db,
				logger,
				loadChannels: () => readAlertChannels(path, "http://127.0.0.1:3128"),
				now: () => new Date(Date.now() - 1000),
				send: async (alert, channels) => {
					sent.push([alert, channels]);
					return [{ channel: "webhook", ok: true }];
				},
			});
			return { tick, lines };
		}

		test("a settings change is used at the next tick, with no restart", async () => {
			await insertTestUser(tdb.db, { role: "administrator" });
			await writeFile(path, JSON.stringify(withWebhook));
			const sent: [Alert, AlertChannels][] = [];
			const { tick } = forwarder(sent);
			await notifyAdministrators(tdb.db, { tone: "danger", title: "One", body: "b" });
			await tick();
			expect(sent.map(([a, c]) => [a.title, c.webhookUrl, c.proxyUrl])).toEqual([
				["One", "https://hooks.example.com/services/s3cret", "http://127.0.0.1:3128"],
			]);
			await writeFile(path, JSON.stringify(NOTIFY_FILE_OFF));
			await notifyAdministrators(tdb.db, { tone: "danger", title: "Two", body: "b" });
			await tick();
			expect(sent).toHaveLength(1);
		});

		test("alerts raised while every channel was off are not sent once one is on", async () => {
			await insertTestUser(tdb.db, { role: "administrator" });
			const sent: [Alert, AlertChannels][] = [];
			const { tick } = forwarder(sent);
			await notifyAdministrators(tdb.db, { tone: "danger", title: "Old", body: "b" });
			await tick();
			await writeFile(path, JSON.stringify(withWebhook));
			await notifyAdministrators(tdb.db, { tone: "danger", title: "New", body: "b" });
			await tick();
			expect(sent.map(([a]) => a.title)).toEqual(["New"]);
		});

		test("alert email gets site alerts such as a certificate notice", async () => {
			await insertTestUser(tdb.db, { role: "administrator" });
			const smtp = {
				host: "smtp.example.edu",
				port: 587 as const,
				username: "",
				password: "",
				from: "portikus@example.edu",
			};
			await writeFile(
				path,
				JSON.stringify({
					...NOTIFY_FILE_OFF,
					smtp,
					alerts: { ...NOTIFY_FILE_OFF.alerts, email: { to: ["ops@example.edu"] } },
				}),
			);
			const sent: [Alert, AlertChannels][] = [];
			const { tick } = forwarder(sent);
			await notifyAdministrators(tdb.db, {
				tone: "danger",
				title: "A certificate did not renew",
				body: "b",
			});
			await tick();
			expect(sent.map(([a, c]) => [a.title, c.email])).toEqual([
				["A certificate did not renew", { smtp, to: ["ops@example.edu"] }],
			]);
		});

		test("an unreadable file is logged by name only and sends nothing", async () => {
			await insertTestUser(tdb.db, { role: "administrator" });
			await writeFile(path, '{"version": 1, "secret": "s3cret"');
			const sent: [Alert, AlertChannels][] = [];
			const { tick, lines } = forwarder(sent);
			await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
			await tick();
			expect(sent).toEqual([]);
			const text = JSON.stringify(lines);
			expect(text).toContain("alert settings could not be read");
			expect(text).not.toContain("s3cret");
			// Held, not dropped: it goes out once the file reads again.
			await writeFile(path, JSON.stringify(withWebhook));
			await tick();
			expect(sent.map(([a]) => a.title)).toEqual(["Down"]);
		});
	});
});

// SPEC.md section 20.4: with the switch on, email and Pushover wait up to a
// minute for the API's stored explanation; the worker never calls a model.
describe.skipIf(skip)("alert explanations", () => {
	const all = {
		pushoverUserKey: "user",
		pushoverAppToken: "app",
		webhookUrl: "http://127.0.0.1:1/hook",
		email: { smtp: {}, to: ["ops@example.edu"] },
	} as unknown as AlertChannels;

	async function switches(enabled: boolean, forward: boolean) {
		await tdb.db
			.updateTable("ai_settings")
			.set({ triage_enabled: enabled, triage_forward: forward })
			.execute();
	}

	async function explain(title: string, text: string) {
		await tdb.db
			.updateTable("notifications")
			.set({ triage: text, triaged_at: new Date().toISOString() })
			.where("title", "=", title)
			.execute();
	}

	/** A forwarder on a fake clock; `onSleep` runs at each wait. */
	function forwarder(channels: AlertChannels, onSleep?: (n: number) => Promise<void>) {
		let clock = Date.now() - 1000;
		let waited = 0;
		const sent: [Alert, AlertChannels][] = [];
		const { logger } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => channels,
			now: () => new Date(clock),
			sleep: async (ms) => {
				clock += ms;
				waited += ms;
				await onSleep?.(waited);
			},
			send: async (alert, to) => {
				sent.push([alert, to]);
				return [{ channel: "webhook", ok: true }];
			},
		});
		return { tick, sent, waited: () => waited };
	}

	beforeEach(async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		await insertTestUser(tdb.db, { role: "administrator" });
	});

	test("appends a stored explanation to email and Pushover only", async () => {
		await switches(true, true);
		const f = forwarder(all);
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await explain("Down", "The controller stopped.");
		await f.tick();
		expect(f.waited()).toBe(0);
		expect(f.sent).toHaveLength(2);
		const [[plain, rest], [withText, to]] = f.sent as [
			[Alert, AlertChannels],
			[Alert, AlertChannels],
		];
		expect(withText).toMatchObject({
			text: "b",
			explanation: "The controller stopped.",
		});
		expect(to).toMatchObject({ pushoverUserKey: "user", webhookUrl: "" });
		expect(to.email).toBeTruthy();
		expect(plain.text).toBe("b");
		expect(plain.explanation).toBeUndefined();
		expect(rest).toMatchObject({ pushoverUserKey: "", email: null });
		expect(rest.webhookUrl).toBe(all.webhookUrl);
	});

	// SPEC.md sections 20.3 and 20.4: a staff change made with a key is a kept
	// site alert, and no administrator setting holds it back or keeps it in.
	describe("a kept site alert", () => {
		const keyAlert = (body: string) =>
			notifyAdministrators(
				tdb.db,
				{ tone: "danger", title: "A staff change was made with an API key", body },
				{ kept: true },
			);

		test("goes to every channel at once, with no wait, while explanations are switched on", async () => {
			await switches(true, true);
			const f = forwarder(all);
			await keyAlert("granted administrator");
			await f.tick();
			expect(f.waited()).toBe(0);
			expect(f.sent).toHaveLength(1);
			const [[alert, to]] = f.sent as [[Alert, AlertChannels]];
			expect(alert).toMatchObject({ tone: "danger", text: "granted administrator" });
			expect(alert.explanation).toBeUndefined();
			expect(to).toEqual(all);
		});

		test("flood control never holds it back", async () => {
			const f = forwarder(all);
			for (let i = 0; i < ALERTS_PER_HOUR; i++) {
				await notifyAdministrators(tdb.db, {
					tone: "warning",
					title: `Flood ${i}`,
					body: "b",
				});
			}
			await f.tick();
			expect(f.sent).toHaveLength(ALERTS_PER_HOUR);
			await keyAlert("first");
			await f.tick();
			await keyAlert("second");
			await f.tick();
			expect(f.sent.slice(ALERTS_PER_HOUR).map(([a]) => a.text)).toEqual([
				"first",
				"second",
			]);
		});
	});

	test("waits for an explanation written after the alert", async () => {
		await switches(true, true);
		const f = forwarder(all, async (waited) => {
			if (waited >= 10_000) await explain("Disk", "The pool is full.");
		});
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Disk", body: "b" });
		await f.tick();
		expect(f.waited()).toBeGreaterThanOrEqual(10_000);
		expect(f.waited()).toBeLessThan(TRIAGE_WAIT_MS);
		expect(f.sent[1]?.[0].explanation).toBe("The pool is full.");
	});

	test("webhook, ntfy and Teams are sent before the wait; only email and Pushover wait", async () => {
		await switches(true, true);
		let sentBeforeWait: AlertChannels[] | null = null;
		const f = forwarder(all, async () => {
			sentBeforeWait ??= f.sent.map(([, to]) => to);
			await explain("Disk", "The pool is full.");
		});
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Disk", body: "b" });
		await f.tick();
		expect(sentBeforeWait).toHaveLength(1);
		expect(sentBeforeWait?.[0]).toMatchObject({
			webhookUrl: all.webhookUrl,
			pushoverUserKey: "",
			email: null,
		});
		expect(f.sent.map(([a]) => a.explanation)).toEqual([
			undefined,
			"The pool is full.",
		]);
	});

	test("a database error while waiting still sends the alert, without an explanation", async () => {
		await switches(true, true);
		const f = forwarder(all, async () => {
			await sql`alter table notifications rename column triage to triage_gone`.execute(
				tdb.db,
			);
		});
		await notifyAdministrators(tdb.db, {
			tone: "danger",
			title: "Root shell",
			body: "b",
		});
		try {
			await f.tick();
		} finally {
			await sql`alter table notifications rename column triage_gone to triage`.execute(
				tdb.db,
			);
		}
		expect(f.sent.map(([a, to]) => [a.text, Boolean(to.email), to.webhookUrl])).toEqual(
			[
				["b", false, all.webhookUrl],
				["b", true, ""],
			],
		);
	});

	test("sends as before when no explanation comes within the minute", async () => {
		await switches(true, true);
		const f = forwarder(all);
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await f.tick();
		expect(f.waited()).toBeGreaterThan(TRIAGE_WAIT_MS - 5_000);
		expect(f.waited()).toBeLessThanOrEqual(TRIAGE_WAIT_MS + 2_000);
		expect(f.sent.map(([a]) => a.text)).toEqual(["b", "b"]);
		expect(f.sent[0]?.[1]).toMatchObject({ webhookUrl: all.webhookUrl, email: null });
		expect(f.sent[1]?.[1]).toMatchObject({ pushoverUserKey: "user", webhookUrl: "" });
	});

	test.each([
		["the forward switch is off", true, false, all],
		["explanations are off", false, true, all],
		[
			"neither email nor Pushover is set",
			true,
			true,
			{ ...all, pushoverUserKey: "", email: null },
		],
	])("neither waits nor appends when %s", async (_name, enabled, forward, channels) => {
		await switches(enabled, forward);
		const f = forwarder(channels as AlertChannels);
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await explain("Down", "The controller stopped.");
		await f.tick();
		expect(f.waited()).toBe(0);
		expect(f.sent.map(([a]) => a.text)).toEqual(["b"]);
	});

	test("an older alert's explanation is not used for a new one", async () => {
		await switches(true, true);
		const admin = (
			await tdb.db.selectFrom("users").select("id").limit(1).executeTakeFirstOrThrow()
		).id;
		await tdb.db
			.insertInto("notifications")
			.values({
				user_id: admin,
				tone: "danger",
				title: "Down",
				body: "b",
				site_alert: true,
				created_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
				triage: "Old explanation.",
			})
			.execute();
		const f = forwarder(all);
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await f.tick();
		expect(f.sent.map(([a]) => a.text)).toEqual(["b", "b"]);
	});
});

// SPEC.md section 20.3: a staff change made with a key reaches the channels
// the operator set at install, whatever the Notifications page now says, and
// is retried until a send succeeds, across a worker restart, but never twice.
describe.skipIf(skip)("kept alerts and the install-time channels", () => {
	const operator: AlertChannels = {
		pushoverUserKey: "operator-user",
		pushoverAppToken: "operator-app",
		webhookUrl: "",
		email: null,
		ntfy: null,
		teamsUrl: "",
	};
	const off: AlertChannels = {
		pushoverUserKey: "",
		pushoverAppToken: "",
		webhookUrl: "",
	};
	const adminHook: AlertChannels = {
		...off,
		webhookUrl: "https://admin.example.com/hook",
	};

	const keyAlert = (body: string) =>
		notifyAdministrators(
			tdb.db,
			{ tone: "danger", title: "A staff change was made with an API key", body },
			{ kept: true },
		);

	/** A forwarder whose send fails, channel by channel, while `failing` says so. */
	function forwarder(live: () => AlertChannels, install: () => Promise<AlertChannels>) {
		const sent: [string, AlertChannels][] = [];
		const failing = { operator: false };
		const { logger, lines } = collectingLogger();
		const tick = createAlertForwarder({
			db: tdb.db,
			logger,
			loadChannels: async () => live(),
			loadOperatorChannels: install,
			now: () => new Date(Date.now() - 1000),
			send: async (alert, to) => {
				sent.push([alert.text, to]);
				const ok = !(failing.operator && to.pushoverUserKey === "operator-user");
				return [{ channel: to.pushoverUserKey ? "pushover" : "webhook", ok }];
			},
		});
		return { tick, sent, failing, lines };
	}

	beforeEach(async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
	});

	test("an administrator who turns every channel off still has a key's staff change sent to the install-time channels", async () => {
		const f = forwarder(
			() => off,
			async () => operator,
		);
		await keyAlert("granted administrator");
		await f.tick();
		expect(f.sent).toEqual([["granted administrator", operator]]);
	});

	test("it goes to the union of both files, and a channel in both is sent once", async () => {
		let live = adminHook;
		const f = forwarder(
			() => live,
			async () => operator,
		);
		await keyAlert("first");
		await f.tick();
		expect(
			f.sent.map(([text, to]) => [text, to.pushoverUserKey, to.webhookUrl]),
		).toEqual([
			["first", "operator-user", ""],
			["first", "", "https://admin.example.com/hook"],
		]);
		f.sent.length = 0;
		live = { ...adminHook, ...operator, webhookUrl: adminHook.webhookUrl };
		await keyAlert("second");
		await f.tick();
		expect(
			f.sent.map(([text, to]) => [text, to.pushoverUserKey, to.webhookUrl]),
		).toEqual([
			["second", "operator-user", ""],
			["second", "", "https://admin.example.com/hook"],
		]);
	});

	test("an alert raised while the worker was down is sent after it starts, and only once", async () => {
		await keyAlert("while down");
		const first = forwarder(
			() => off,
			async () => operator,
		);
		await first.tick();
		await first.tick();
		expect(first.sent.map(([text]) => text)).toEqual(["while down"]);
		const restarted = forwarder(
			() => off,
			async () => operator,
		);
		await restarted.tick();
		expect(restarted.sent).toEqual([]);
	});

	test("a failed send is retried, also after a restart, and within one run the channels that took it are not sent it again", async () => {
		const f = forwarder(
			() => adminHook,
			async () => operator,
		);
		f.failing.operator = true;
		await keyAlert("granted administrator");
		await f.tick();
		await f.tick();
		expect(f.sent.map(([, to]) => to.pushoverUserKey || to.webhookUrl)).toEqual([
			"operator-user",
			"https://admin.example.com/hook",
			"operator-user",
		]);
		const restarted = forwarder(
			() => adminHook,
			async () => operator,
		);
		await restarted.tick();
		await restarted.tick();
		expect(restarted.sent.map(([, to]) => to.pushoverUserKey || to.webhookUrl)).toEqual(
			["operator-user", "https://admin.example.com/hook"],
		);
	});

	test("one install-time channel refusing an alert does not hold back later kept alerts from the page's channels", async () => {
		const f = forwarder(
			() => adminHook,
			async () => operator,
		);
		f.failing.operator = true;
		await keyAlert("one");
		await f.tick();
		await keyAlert("two");
		await f.tick();
		const toPage = f.sent.filter(([, to]) => to.webhookUrl !== "");
		expect(toPage.map(([text]) => text)).toEqual(["one", "two"]);
		f.failing.operator = false;
		await f.tick();
		await f.tick();
		const toOperator = f.sent.filter(([, to]) => to.pushoverUserKey !== "");
		expect(toOperator.map(([text]) => text)).toEqual([
			"one",
			"one",
			"two",
			"one",
			"two",
		]);
	});

	test("a kept alert that commits after a newer one was sent is still sent", async () => {
		const f = forwarder(
			() => off,
			async () => operator,
		);
		await keyAlert("newer");
		await f.tick();
		// A transaction that began earlier commits now: its rows carry the earlier start time.
		await keyAlert("older");
		await sql`update notifications set created_at = created_at - interval '1 minute'
			where body = 'older'`.execute(tdb.db);
		await f.tick();
		await f.tick();
		expect(f.sent.map(([text]) => text)).toEqual(["newer", "older"]);
	});

	test(`an alert no install-time channel takes is retried ${KEPT_ALERT_TRIES} times, then given up with one log line`, async () => {
		const f = forwarder(
			() => off,
			async () => operator,
		);
		f.failing.operator = true;
		await keyAlert("granted administrator to someone");
		for (let i = 0; i < KEPT_ALERT_TRIES + 3; i++) await f.tick();
		expect(f.sent).toHaveLength(KEPT_ALERT_TRIES);
		const given = f.lines.filter((l) => JSON.stringify(l).includes("given up"));
		expect(given).toHaveLength(1);
		expect(JSON.stringify(given)).not.toContain("someone");
		expect(JSON.stringify(given)).not.toContain("operator-user");
		const restarted = forwarder(
			() => off,
			async () => operator,
		);
		await restarted.tick();
		expect(restarted.sent).toEqual([]);
	});

	test("an unreadable install-time file holds kept alerts for those channels until it reads, while the page's channels get them at once", async () => {
		let broken = true;
		const f = forwarder(
			() => adminHook,
			async () => {
				if (broken) throw new Error("cannot read /etc/portikus/notify-operator.json");
				return operator;
			},
		);
		await keyAlert("held");
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Disk", body: "b" });
		// Ticks with the file unreadable try no install-time send, so they do not count against the alert.
		for (let i = 0; i < KEPT_ALERT_TRIES + 1; i++) await f.tick();
		expect(f.sent.map(([text, to]) => [text, to.webhookUrl])).toEqual([
			["held", adminHook.webhookUrl],
			["b", adminHook.webhookUrl],
		]);
		expect(JSON.stringify(f.lines)).toContain(
			"install-time alert channels could not be read",
		);
		broken = false;
		await f.tick();
		await f.tick();
		expect(f.sent.slice(2)).toEqual([["held", operator]]);
	});

	test("an unreadable page file holds ordinary alerts but not a kept alert, which goes once to the install-time channels", async () => {
		let broken = true;
		const f = forwarder(
			() => {
				if (broken) throw new Error("cannot read /etc/portikus/notify.json");
				return adminHook;
			},
			async () => operator,
		);
		await keyAlert("granted administrator");
		await notifyAdministrators(tdb.db, { tone: "warning", title: "Disk", body: "b" });
		await f.tick();
		await f.tick();
		expect(f.sent).toEqual([["granted administrator", operator]]);
		expect(JSON.stringify(f.lines)).toContain("alert settings could not be read");
		broken = false;
		await f.tick();
		expect(f.sent.slice(1).map(([text, to]) => [text, to.webhookUrl])).toEqual([
			["b", adminHook.webhookUrl],
		]);
	});

	test("with the page file unreadable and the install-time file too, a kept alert waits for either", async () => {
		let pageBroken = true;
		let operatorBroken = true;
		const f = forwarder(
			() => {
				if (pageBroken) throw new Error("cannot read /etc/portikus/notify.json");
				return adminHook;
			},
			async () => {
				if (operatorBroken)
					throw new Error("cannot read /etc/portikus/notify-operator.json");
				return operator;
			},
		);
		await keyAlert("held");
		for (let i = 0; i < KEPT_ALERT_TRIES + 1; i++) await f.tick();
		expect(f.sent).toEqual([]);
		operatorBroken = false;
		await f.tick();
		expect(f.sent).toEqual([["held", operator]]);
		pageBroken = false;
		await f.tick();
		expect(f.sent).toHaveLength(1);
	});

	test("with no install-time channel and the page file unreadable, a kept alert waits for the page's channels and is not given up", async () => {
		let pageBroken = true;
		const f = forwarder(
			() => {
				if (pageBroken) throw new Error("cannot read /etc/portikus/notify.json");
				return adminHook;
			},
			async () => off,
		);
		await keyAlert("waiting");
		for (let i = 0; i < KEPT_ALERT_TRIES + 1; i++) await f.tick();
		expect(f.sent).toEqual([]);
		pageBroken = false;
		await f.tick();
		expect(f.sent.map(([text, to]) => [text, to.webhookUrl])).toEqual([
			["waiting", adminHook.webhookUrl],
		]);
	});

	test("with neither file set, a kept alert is passed over, as before", async () => {
		const f = forwarder(
			() => off,
			async () => off,
		);
		await keyAlert("nowhere");
		await f.tick();
		expect(f.sent).toEqual([]);
		const restarted = forwarder(
			() => adminHook,
			async () => off,
		);
		await restarted.tick();
		expect(restarted.sent).toEqual([]);
	});
});
