/**
 * The worker's database role gets only what its queries need, and nothing
 * that could make it an administrator (SPEC.md §24.9, ADR 0044).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, type Database, notifyAdministrators } from "@portikus/db";
import {
	hasTestDb,
	insertTestLtiMembership,
	insertTestLtiUser,
	insertTestUser,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { pruneAgentUsage, storeAgentUsage } from "./agent-usage.js";
import { createAlertSources } from "./alert-sources.js";
import { createAlertForwarder } from "./alerts.js";
import { remindExpiringApiKeys } from "./api-key-reminders.js";
import {
	createAuditRetention,
	pruneAuditEvents,
	startAuditRetention,
} from "./audit-retention.js";
import { backupVmTick, pullRequest } from "./backups.js";
import { createEgressSync } from "./egress.js";
import { FakeControllerClient } from "./fake-controller.js";
import { createGuard } from "./guard.js";
import { createHealthSampler } from "./health.js";
import { seedSettings } from "./index.js";
import { settleInFlight } from "./lifecycle.js";
import { createLimitsSync } from "./limits.js";
import { createLogLevelSync } from "./log-level.js";
import { lastLiftAt } from "./network-guard.js";
import { pruneNotifications } from "./notifications.js";
import { createPackageSurvey } from "./package-survey.js";
import { serveProcessSnapshots } from "./process-snapshots.js";
import { createQuotaSync } from "./quota.js";
import { reconcile } from "./reconcile.js";
import { runStudentRetention } from "./student-retention.js";
import { pruneEndedTerminals } from "./terminal-prune.js";
import { useTestDb } from "./test-db.js";

const GRANTS_FILE = join(
	import.meta.dirname,
	"../../../infra/ansible/roles/portikus/files/worker-grants.sql",
);
const grantsSql = readFileSync(GRANTS_FILE, "utf8");

type Verb = "SELECT" | "INSERT" | "UPDATE" | "DELETE";

/** Table to verb to the granted columns, or null when the whole table is granted. */
function grantedColumns(): Map<string, Map<Verb, Set<string> | null>> {
	const out = new Map<string, Map<Verb, Set<string> | null>>();
	const body = grantsSql.replace(/--.*$/gm, "").replace(/\s+/g, " ");
	for (const m of body.matchAll(
		/GRANT ([A-Z, ]+?)(?: \(([^)]*)\))? ON (?!SEQUENCE)([a-z_, ]+?) TO /g,
	)) {
		const verbs = (m[1] ?? "").split(",").map((v) => v.trim() as Verb);
		const columns = m[2] === undefined ? null : m[2].split(",").map((c) => c.trim());
		for (const table of (m[3] ?? "").split(",").map((t) => t.trim())) {
			const byVerb = out.get(table) ?? new Map<Verb, Set<string> | null>();
			for (const v of verbs) {
				const had = byVerb.get(v);
				if (columns === null || had === null) byVerb.set(v, null);
				else byVerb.set(v, new Set([...(had ?? []), ...columns]));
			}
			out.set(table, byVerb);
		}
	}
	return out;
}

/** Table to the verbs the file grants, column grants included. */
function granted(): Map<string, Set<Verb>> {
	return new Map(
		[...grantedColumns()].map(([table, byVerb]) => [table, new Set(byVerb.keys())]),
	);
}

/**
 * Split `text` at the commas outside brackets and quotes, up to the first
 * semicolon outside them or the bracket that closes the one `text` starts in.
 */
function topLevel(text: string): { parts: string[]; length: number } {
	const parts: string[] = [];
	let depth = 0;
	let quote = "";
	let from = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (quote) {
			if (c === "\\") i++;
			else if (c === quote) quote = "";
		} else if (c === '"' || c === "'" || c === "`") quote = c;
		else if ("([{".includes(c)) depth++;
		else if (depth === 0 && ")]};".includes(c)) {
			parts.push(text.slice(from, i));
			return { parts, length: i };
		} else if (")]}".includes(c)) depth--;
		else if (c === "," && depth === 0) {
			parts.push(text.slice(from, i));
			from = i + 1;
		}
	}
	parts.push(text.slice(from));
	return { parts, length: text.length };
}

/**
 * Every column the worker writes, as "VERB table.column", from .values({...}),
 * .set({...}) and .doUpdateSet({...}). A write whose columns the scan cannot
 * read (a computed key, a spread, a variable or a callback) is
 * "VERB table.* (file)", so it is checked rather than missed.
 */
function writtenColumns(): string[] {
	const out: string[] = [];
	const files = readdirSync(import.meta.dirname).filter(
		(f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "fake-controller.ts",
	);
	for (const file of files) {
		const text = readFileSync(join(import.meta.dirname, file), "utf8");
		for (const write of text.matchAll(/(insertInto|updateTable)\("([a-z_]+)"\)/g)) {
			const [, call, table] = write;
			const at = write.index + write[0].length;
			const statement = text.slice(at, at + topLevel(text.slice(at)).length);
			for (const method of statement.matchAll(/\.(values|set|doUpdateSet)\(\s*/g)) {
				const verb =
					call === "insertInto" && method[1] === "values" ? "INSERT" : "UPDATE";
				const rest = statement.slice(method.index + method[0].length);
				const fields = rest.startsWith("{") ? topLevel(rest.slice(1)).parts : null;
				const columns = fields
					?.map((f) => f.trim())
					.filter((f) => f !== "")
					.map((f) => /^([a-z_]+)\s*(?::|$)/.exec(f)?.[1]);
				if (!columns || columns.some((c) => c === undefined)) {
					out.push(`${verb} ${table}.* (${file})`);
					continue;
				}
				for (const column of columns) out.push(`${verb} ${table}.${column}`);
			}
		}
	}
	return out;
}

/**
 * The columns each computed write can reach, for writes on a table whose
 * grant names columns. The alert flags are the AlertFlag type in alert-sources.ts.
 */
const COMPUTED_WRITES: Record<string, string[]> = {
	"UPDATE settings.* (alert-sources.ts)": [
		"alert_reboot_raised",
		"alert_signin_raised",
		"alert_root_fs_raised",
		"alert_incus_raised",
	],
};

/** Table to the verbs the worker's own source uses on it. */
function used(): Map<string, Set<Verb>> {
	const out = new Map<string, Set<Verb>>();
	const add = (table: string, ...verbs: Verb[]) => {
		const set = out.get(table) ?? new Set<Verb>();
		for (const v of verbs) set.add(v);
		out.set(table, set);
	};
	const files = readdirSync(import.meta.dirname).filter(
		(f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "fake-controller.ts",
	);
	for (const file of files) {
		const text = readFileSync(join(import.meta.dirname, file), "utf8");
		const builder =
			/(selectFrom|innerJoin|leftJoin|insertInto|updateTable|deleteFrom)\("([a-z_]+)/g;
		for (const [, call, table] of text.matchAll(builder)) {
			if (!table) continue;
			// A WHERE clause reads, so every write also needs SELECT.
			if (call === "insertInto") add(table, "INSERT");
			else if (call === "updateTable") add(table, "UPDATE", "SELECT");
			else if (call === "deleteFrom") add(table, "DELETE", "SELECT");
			else add(table, "SELECT");
		}
		for (const [, raw] of text.matchAll(/sql(?:<[^>]*>)?`([^`]*)`/g)) {
			const words = /\b(update|delete from|insert into|from|join)\s+([a-z_]+)/g;
			for (const [, verb, table] of (raw ?? "").matchAll(words)) {
				if (!table || !knownTables.has(table)) continue;
				if (verb === "update") add(table, "UPDATE", "SELECT");
				else if (verb === "delete from") add(table, "DELETE", "SELECT");
				else if (verb === "insert into") add(table, "INSERT");
				else add(table, "SELECT");
			}
		}
	}
	return out;
}

/** The tables `Database` in packages/db/src/schema.ts names. */
function schemaTables(): Set<string> {
	const schema = readFileSync(
		join(import.meta.dirname, "../../../packages/db/src/schema.ts"),
		"utf8",
	);
	const body = schema.split("export interface Database {")[1]?.split("}")[0] ?? "";
	return new Set([...body.matchAll(/^\t([a-z_]+):/gm)].map((m) => m[1] ?? ""));
}
const knownTables = schemaTables();

/**
 * Tables whose rows sign someone in or say who they are, and the sign-in
 * guess counts, which a worker could otherwise reset (ADR 0053).
 */
const AUTH_TABLES = [
	"signin_counters",
	"sessions",
	"preview_grants",
	"preview_sessions",
	"lti_login_states",
	"lti_contexts",
	"lti_memberships",
	"account_links",
	"account_link_intents",
];

describe("worker-grants.sql", () => {
	test("grants every verb the worker's queries use", () => {
		const have = granted();
		const missing: string[] = [];
		for (const [table, verbs] of used()) {
			for (const verb of verbs) {
				if (!have.get(table)?.has(verb)) missing.push(`${verb} on ${table}`);
			}
		}
		expect(missing).toEqual([]);
	});

	test("grants nothing on an auth table and only SELECT on users", () => {
		const have = granted();
		for (const table of AUTH_TABLES) expect(have.get(table), table).toBeUndefined();
		expect([...(have.get("users") ?? [])]).toEqual(["SELECT"]);
		expect(grantsSql).toMatch(/REVOKE portikus FROM "portikus-worker"/);
	});

	test("writes only the columns a column grant names", () => {
		const have = grantedColumns();
		const writes = writtenColumns();
		// The worker seeds settings and records the egress outcome there.
		expect(writes).toContain("UPDATE settings.egress_applied_version");
		const outside = writes.filter((w) => {
			const [verb, target] = w.split(" ") as [Verb, string];
			const [table, column] = target.split(".") as [string, string];
			const columns = have.get(table)?.get(verb);
			if (columns === null) return false;
			const reached = column.startsWith("*") ? COMPUTED_WRITES[w] : [column];
			return !reached?.every((c) => columns?.has(c));
		});
		expect(outside).toEqual([]);
	});

	test("sees a write whose columns are computed, not written out", () => {
		// alert-sources.ts saves each alert flag with .set({ [flag]: value }).
		expect(writtenColumns()).toContain("UPDATE settings.* (alert-sources.ts)");
	});

	test("lets the worker update the alert flags it keeps in settings", () => {
		const updatable = grantedColumns().get("settings")?.get("UPDATE");
		for (const flag of [
			"alert_reboot_raised",
			"alert_signin_raised",
			"alert_root_fs_raised",
			"alert_incus_raised",
		])
			expect(updatable?.has(flag), flag).toBe(true);
	});

	test("lets the worker update the profile caps it last saw, and no other site limit (SPEC.md sections 23.6, 24.9)", () => {
		const updatable = grantedColumns().get("settings")?.get("UPDATE");
		expect(updatable?.has("profile_network_caps")).toBe(true);
		for (const column of [
			"workspace_cpu",
			"workspace_network_up_mbit",
			"network_guard_enabled",
		])
			expect(updatable?.has(column), column).toBe(false);
		expect(writtenColumns()).toContain("UPDATE settings.profile_network_caps");
	});

	test("lets the worker mark a kept alert as forwarded, and nothing else of a notification (SPEC.md section 20.3)", () => {
		const updatable = grantedColumns().get("notifications")?.get("UPDATE");
		expect(updatable ? [...updatable] : updatable).toEqual([
			"forwarded_to_operator_at",
		]);
		// 0090's mark in settings is no longer read, so the worker may not move it.
		expect(
			grantedColumns().get("settings")?.get("UPDATE")?.has("alert_kept_forwarded_at"),
		).toBe(false);
	});

	test("drops the membership in portikus before, not inside, its transaction", () => {
		const [before, after] = grantsSql.split(/^BEGIN;$/m);
		expect(before).toMatch(/REVOKE portikus FROM "portikus-worker"/);
		expect(before).toMatch(/pg_auth_members/);
		expect(after).not.toMatch(/REVOKE portikus/);
		expect(after?.trimEnd()).toMatch(/COMMIT;$/);
	});

	test("names only tables that exist", () => {
		for (const table of granted().keys())
			expect(knownTables.has(table), table).toBe(true);
	});
});

const skip = !hasTestDb();
const role = `pk_worker_test_${process.pid}`;
const owner = `pk_owner_test_${process.pid}`;

/** The grants file for this test's roles, in psql's two steps. */
function grantsFor(worker: string, member: string): [string, string] {
	const text = grantsSql
		.replaceAll('"portikus-worker"', `"${worker}"`)
		.replaceAll("'portikus-worker'", `'${worker}'`)
		.replaceAll("'portikus'", `'${member}'`)
		.replaceAll("REVOKE portikus FROM", `REVOKE "${member}" FROM`)
		.replaceAll("OWNER TO portikus;", `OWNER TO "${member}";`);
	const [before, after] = text.split(/^BEGIN;$/m);
	return [before ?? "", `BEGIN;${after ?? ""}`];
}

// Registered before useTestDb, so it runs after the database is dropped (hooks
// unwind in reverse): a role cannot be dropped while its tables still exist.
afterAll(async () => {
	if (skip) return;
	const server = createDb(process.env.TEST_DATABASE_URL ?? "", 1);
	await sql
		.raw(`DROP ROLE IF EXISTS "${role}"; DROP ROLE IF EXISTS "${owner}"`)
		.execute(server);
	await server.destroy();
});

const tdb = useTestDb();
let worker: Kysely<Database>;

/** Run the grants file for a role of this test's own; roles are server-wide. */
beforeAll(async () => {
	if (skip) return;
	await sql
		.raw(`DROP ROLE IF EXISTS "${role}"; CREATE ROLE "${role}" NOLOGIN`)
		.execute(tdb.db);
	// The owner stands in for portikus, which migrates and so owns the tables;
	// the retention function deletes from audit_events and reads the hold in settings,
	// and the network guard's function (migration 0095) reads audit_events.
	await sql
		.raw(
			`DROP ROLE IF EXISTS "${owner}"; CREATE ROLE "${owner}" NOLOGIN;
			GRANT CREATE ON SCHEMA public TO "${owner}";
			ALTER TABLE audit_events OWNER TO "${owner}";
			ALTER TABLE settings OWNER TO "${owner}";
			ALTER FUNCTION public.last_network_lift_at(uuid, text) OWNER TO "${owner}"`,
		)
		.execute(tdb.db);
	for (const part of grantsFor(role, owner)) await sql.raw(part).execute(tdb.db);
	// A startup option makes every connection act as the role, as peer auth does.
	const url = new URL(process.env.TEST_DATABASE_URL ?? "");
	url.searchParams.set("options", `-c role=${role}`);
	worker = createDb(url.toString(), 2);
});

// The worker's own start seeds the settings row, and truncating removes it.
beforeEach(async () => {
	if (!skip) await seedSettings(tdb.db, 600);
});

afterAll(async () => {
	if (skip) return;
	await worker.destroy();
});

describe.skipIf(skip)("the worker's role", () => {
	test("runs every worker loop without a permission error", async () => {
		const admin = await insertTestUser(tdb.db, { role: "administrator" });
		const student = await insertTestUser(tdb.db, { shutdown_grace_seconds: 60 });
		await tdb.db
			.insertInto("workspaces")
			.values({
				label: "grants-ws",
				owner_user_id: student,
				incus_instance_name: "ws-grants",
				state: "running",
				desired_state: "running",
				disconnected_at: new Date(Date.now() - 3_600_000).toISOString(),
			})
			.execute();
		expect(admin).toBeTruthy();

		const { logger, lines } = collectingLogger("debug");
		const controller = new FakeControllerClient();
		const now = () => new Date();
		await seedSettings(worker, 600);
		await notifyAdministrators(worker, { tone: "warning", title: "t", body: "b" });
		await pruneNotifications(worker, new Date());
		await pruneEndedTerminals(worker, new Date());
		await pruneAuditEvents(worker);
		await reconcile(
			worker,
			controller,
			{
				PRESENCE_TTL_SECONDS: 60,
				SHUTDOWN_GRACE_SECONDS: 600,
				START_TIMEOUT_SECONDS: 60,
				STOP_TIMEOUT_SECONDS: 30,
				STATUS_REFRESH_SECONDS: 15,
				WORKSPACE_RECOVERY_SIZE_GIB: 3,
				PREVIEW_SUFFIX: "preview.example.edu",
			},
			new Date(),
			{ log: logger },
		);
		await settleInFlight();
		const opts = { db: worker, controller, logger, now };
		await createHealthSampler(opts)();
		await createGuard(opts)();
		await createEgressSync(opts)();
		await createQuotaSync(opts)();
		await createLimitsSync(opts)();
		await createPackageSurvey(opts)();
		await createLogLevelSync({ db: worker, logger, envLevel: "info", controller })();
		await serveProcessSnapshots(worker, controller, logger);
		await backupVmTick({ db: worker, controller, logger });
		await pullRequest(worker, new Date());
		// The usage upsert writes the same row twice, so its update path runs too.
		const usage = {
			bootId: crypto.randomUUID(),
			rows: [
				{
					day: "2026-10-10",
					agent: "claude" as const,
					model: "claude-sonnet-5",
					sessions: 1,
					inputTokens: 1,
					outputTokens: 1,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					costUsd: 0.01,
					linesAdded: 0,
					linesRemoved: 0,
				},
			],
		};
		await storeAgentUsage(worker, student, usage, new Date());
		await storeAgentUsage(worker, student, usage, new Date());
		await pruneAgentUsage(worker, new Date());
		await createAlertSources({ db: worker, logger })();
		await createAlertForwarder({
			db: worker,
			logger,
			loadChannels: async () => ({
				pushoverUserKey: "",
				pushoverAppToken: "",
				webhookUrl: "http://x",
			}),
			now: () => new Date(0),
			send: async () => [],
		})();

		expect(JSON.stringify(lines)).not.toMatch(/permission denied/i);
		const stopped = await tdb.db
			.selectFrom("workspaces")
			.select("state")
			.where("label", "=", "grants-ws")
			.executeTakeFirstOrThrow();
		expect(stopped.state).not.toBe("running");
	});

	test("the alert forwarder reads the explanation switches and text as the restricted role", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		await tdb.db
			.updateTable("ai_settings")
			.set({ triage_enabled: true, triage_forward: true })
			.execute();
		await notifyAdministrators(tdb.db, { tone: "danger", title: "Down", body: "b" });
		await tdb.db
			.updateTable("notifications")
			.set({ triage: "The controller stopped.", triaged_at: new Date().toISOString() })
			.where("title", "=", "Down")
			.execute();
		const { logger, lines } = collectingLogger("debug");
		// The earlier test's alert is also in the table; only this one has an explanation.
		const sent: [string, string | undefined][] = [];
		let clock = Date.now() - 60_000;
		await createAlertForwarder({
			db: worker,
			logger,
			loadChannels: async () => ({
				pushoverUserKey: "user",
				pushoverAppToken: "app",
				webhookUrl: "",
			}),
			now: () => new Date(clock),
			sleep: async (ms) => {
				clock += ms;
			},
			send: async (alert) => {
				if (alert.title === "Down") sent.push([alert.text, alert.explanation]);
				return [];
			},
		})();
		expect(JSON.stringify(lines)).not.toMatch(/permission denied|could not be read/i);
		expect(sent).toEqual([["b", "The controller stopped."]]);
	});

	test("a kept alert is sent and marked as forwarded as the restricted role", async () => {
		await insertTestUser(tdb.db, { role: "administrator" });
		await notifyAdministrators(
			tdb.db,
			{ tone: "danger", title: "Kept as worker", body: "b" },
			{ kept: true },
		);
		const { logger, lines } = collectingLogger("debug");
		const sent: string[] = [];
		const tick = createAlertForwarder({
			db: worker,
			logger,
			loadChannels: async () => ({
				pushoverUserKey: "",
				pushoverAppToken: "",
				webhookUrl: "",
			}),
			loadOperatorChannels: async () => ({
				pushoverUserKey: "user",
				pushoverAppToken: "app",
				webhookUrl: "",
			}),
			send: async (alert) => {
				sent.push(alert.title);
				return [{ channel: "pushover", ok: true }];
			},
		});
		await tick();
		await tick();
		expect(JSON.stringify(lines)).not.toMatch(/permission denied/i);
		expect(sent.filter((t) => t === "Kept as worker")).toHaveLength(1);
		const unmarked = await tdb.db
			.selectFrom("notifications")
			.select("id")
			.where("title", "=", "Kept as worker")
			.where("forwarded_to_operator_at", "is", null)
			.execute();
		expect(unmarked).toEqual([]);
	});

	test("an alert tick saves its raised flag as the restricted role", async () => {
		const dir = mkdtempSync(join(tmpdir(), "grants-alert-"));
		const rebootFile = join(dir, "reboot-required");
		writeFileSync(rebootFile, "");
		const { logger, lines } = collectingLogger("debug");
		try {
			await createAlertSources({ db: worker, logger, rebootFile })();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		expect(JSON.stringify(lines)).not.toMatch(/alert source check failed/);
		const row = await tdb.db
			.selectFrom("settings")
			.select("alert_reboot_raised")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.alert_reboot_raised).toBe(true);
	});

	test("student retention warns and deletes only through its functions", async () => {
		const student = await insertTestLtiUser(tdb.db);
		const course = await insertTestLtiMembership(tdb.db, student, {
			contextId: "grants-retention",
		});
		await sql`update lti_contexts set closed_at = now() - interval '900 days'
			where id = ${course}`.execute(tdb.db);
		const { logger, lines } = collectingLogger("debug");
		const deps = {
			db: worker,
			controller: new FakeControllerClient(),
			logger,
			mail: { notifyFile: "/nonexistent/notify.json" },
			publicUrl: undefined,
			stopTimeoutSeconds: 30,
		};
		expect(await runStudentRetention(deps)).toMatchObject({ unwarned: 1 });
		const warned = await sql<{
			ok: boolean;
		}>`select public.retention_record_warning(${student}) as ok`.execute(worker);
		expect(warned.rows[0]?.ok).toBe(true);
		// Only the functions write the warning; the role cannot move it back itself.
		await expect(
			sql`update users set retention_warned_at = now() - interval '40 days'
				where id = ${student}`.execute(worker),
		).rejects.toThrow(/permission denied/);
		await expect(
			sql`select public.retention_deletable(${student})`.execute(worker),
		).rejects.toThrow(/permission denied/);
		await sql`update users set retention_warned_at = now() - interval '31 days'
			where id = ${student}`.execute(tdb.db);

		expect(await runStudentRetention(deps)).toMatchObject({ deleted: 1 });
		expect(JSON.stringify(lines)).not.toMatch(/permission denied/i);
		const left = await tdb.db
			.selectFrom("users")
			.select("id")
			.where("id", "=", student)
			.execute();
		expect(left).toEqual([]);
	});

	test("cannot sign anyone in or change who is an administrator", async () => {
		const someone = await insertTestUser(tdb.db);
		const denied = /permission denied/;
		await expect(
			sql`insert into sessions (id, user_id, expires_at) values ('forged', ${someone}, now() + interval '1 day')`.execute(
				worker,
			),
		).rejects.toThrow(denied);
		await expect(sql`select id from sessions`.execute(worker)).rejects.toThrow(denied);
		await expect(
			worker
				.insertInto("users")
				.values({
					oidc_issuer: "x",
					oidc_subject: "y",
					display_name: "z",
					role: "administrator",
				})
				.execute(),
		).rejects.toThrow(denied);
		await expect(
			worker
				.updateTable("users")
				.set({ role: "administrator" })
				.where("id", "=", someone)
				.execute(),
		).rejects.toThrow(denied);
		await expect(
			worker.updateTable("settings").set({ egress_mode: "open" }).execute(),
		).rejects.toThrow(denied);
		await expect(worker.deleteFrom("audit_events").execute()).rejects.toThrow(denied);
	});

	test("reads only the api_keys columns the expiry reminder uses, and the reminder still works (SPEC.md sections 24.8, 24.13)", async () => {
		const owner = await insertTestUser(tdb.db);
		const expiresAt = new Date(Date.now() + 2 * 86_400_000);
		await tdb.db
			.insertInto("api_keys")
			.values({
				user_id: owner,
				name: "grant key",
				token_hash: "hash-grants-test",
				display_prefix: "pk_grnt",
				period_days: 30,
				expires_at: expiresAt,
			})
			.execute();
		const denied = /permission denied/;
		await expect(
			worker.selectFrom("api_keys").select("token_hash").execute(),
		).rejects.toThrow(denied);
		await expect(sql`select * from api_keys`.execute(worker)).rejects.toThrow(denied);
		await expect(
			worker.selectFrom("api_keys").select("scope").execute(),
		).rejects.toThrow(denied);
		await expect(
			worker.selectFrom("api_keys").select("last_used_at").execute(),
		).rejects.toThrow(denied);
		const { logger, lines } = collectingLogger("debug");
		expect(await remindExpiringApiKeys(worker, new Date(), logger)).toBe(1);
		expect(JSON.stringify(lines)).not.toMatch(/permission denied/i);
		const recorded = await tdb.db
			.selectFrom("api_keys")
			.select("expiry_reminded_for")
			.where("user_id", "=", owner)
			.executeTakeFirstOrThrow();
		expect(recorded.expiry_reminded_for?.getTime()).toBe(expiresAt.getTime());
	});

	test("updates the profile caps it last saw as the restricted role, but no other site limit", async () => {
		await seedSettings(worker, 600);
		await worker
			.updateTable("settings")
			.set({ profile_network_caps: JSON.stringify({ up: "10Mbit", down: "200Mbit" }) })
			.where("id", "=", 1)
			.execute();
		const row = await tdb.db
			.selectFrom("settings")
			.select("profile_network_caps")
			.where("id", "=", 1)
			.executeTakeFirstOrThrow();
		expect(row.profile_network_caps).toEqual({ up: "10Mbit", down: "200Mbit" });
		for (const set of [
			{ workspace_cpu: 8 },
			{ workspace_network_up_mbit: 50 },
			{ network_guard_enabled: false },
		])
			await expect(worker.updateTable("settings").set(set).execute()).rejects.toThrow(
				/permission denied/,
			);
	});

	describe("the network guard", () => {
		const WS = "33333333-3333-3333-3333-333333333333";
		const lift = (metadata: object | null) =>
			tdb.db
				.insertInto("audit_events")
				.values({
					actor: "worker",
					target: WS,
					action: "workspace.network_throttle_lifted",
					result: "ok",
					metadata: metadata === null ? null : JSON.stringify(metadata),
				})
				.execute();

		test("the worker still cannot read an audit row's target or metadata", async () => {
			await lift(null);
			await expect(
				worker.selectFrom("audit_events").select("target").execute(),
			).rejects.toThrow(/permission denied/);
			await expect(
				worker.selectFrom("audit_events").select("metadata").execute(),
			).rejects.toThrow(/permission denied/);
		});

		test("reads when a direction was last lifted, as the worker role", async () => {
			expect(await lastLiftAt(worker, WS, "up")).toBeNull();
			await lift({ directions: ["up"] });
			expect(await lastLiftAt(worker, WS, "up")).toBeInstanceOf(Date);
			expect(await lastLiftAt(worker, WS, "down")).toBeNull();
			await lift(null);
			expect(await lastLiftAt(worker, WS, "down")).toBeInstanceOf(Date);
		});

		test("only the worker and the owner may run the function", async () => {
			const { rows } = await sql<{ grantees: string[] }>`select array(
					select coalesce(g.rolname::text, 'PUBLIC')
					from aclexplode(p.proacl) a
					left join pg_roles g on g.oid = a.grantee
					where a.privilege_type = 'EXECUTE') as grantees
				from pg_proc p where p.proname = 'last_network_lift_at'`.execute(tdb.db);
			expect(rows).toHaveLength(1);
			expect([...(rows[0]?.grantees ?? [])].sort()).toEqual([owner, role].sort());
		});

		test("a guard tick on a running workspace runs without a permission error", async () => {
			const student = await insertTestUser(tdb.db);
			await seedSettings(worker, 600);
			await tdb.db
				.insertInto("workspaces")
				.values({
					label: "grants-network",
					owner_user_id: student,
					incus_instance_name: "ws-grants-network",
					state: "running",
					desired_state: "running",
				})
				.execute();
			const controller = new FakeControllerClient();
			controller.usageResult = [
				{
					name: "ws-grants-network",
					cpuUsageNs: 1,
					bootMarker: 1,
					cpuLimit: 2,
					memoryBytes: 1,
					memoryLimitBytes: 4,
					cpuAllowance: null,
					rxBytes: 1,
					txBytes: 1,
				},
			];
			const { logger, lines } = collectingLogger("debug");
			await createGuard({ db: worker, controller, logger, now: () => new Date() })();
			expect(JSON.stringify(lines)).not.toMatch(/permission denied/i);
			expect(lines.filter((l) => l.msg === "guard workspace check failed")).toEqual([]);
		});
	});

	describe("the audit retention function", () => {
		const DAY = 86_400_000;
		const addEvent = (daysAgo: number, secret = "actor") =>
			tdb.db
				.insertInto("audit_events")
				.values({
					actor: secret,
					target: "target",
					action: "auth.login",
					result: "ok",
					at: new Date(Date.now() - daysAgo * DAY).toISOString(),
				})
				.execute();
		const ages = async () =>
			(await tdb.db.selectFrom("audit_events").select("at").execute())
				.map((r) => Math.round((Date.now() - r.at.getTime()) / DAY))
				.sort((a, b) => a - b);

		test("deletes a row 366 days old and keeps one 364 days old", async () => {
			await addEvent(366);
			await addEvent(364);
			await addEvent(400);
			await addEvent(0);

			expect(await pruneAuditEvents(worker)).toBe(2);
			expect(await ages()).toEqual([0, 364]);
		});

		test("deletes every old row across several batches", async () => {
			for (let n = 0; n < 7; n++) await addEvent(400 + n);
			await addEvent(1);

			expect(await pruneAuditEvents(worker, 3)).toBe(7);
			expect(await ages()).toEqual([1]);
		});

		test("deletes old rows that fill a whole number of batches", async () => {
			for (let n = 0; n < 6; n++) await addEvent(400 + n);

			expect(await pruneAuditEvents(worker, 3)).toBe(6);
			expect(await ages()).toEqual([]);
		});

		test("clamps a batch size that is zero, negative or missing to a small, safe one", async () => {
			for (let n = 0; n < 4; n++) await addEvent(400 + n);
			const call = async (size: string) =>
				(
					await sql<{
						n: number;
					}>`select public.prune_audit_events(${sql.raw(size)}) as n`.execute(worker)
				).rows[0]?.n;

			expect(await call("0")).toBe(1);
			expect(await call("-5")).toBe(1);
			expect((await ages()).length).toBe(2);
			expect(await call("null")).toBe(2);
		});

		test("takes no date, so the worker cannot reach a recent row", async () => {
			await addEvent(10);
			await addEvent(364);
			await expect(
				sql`select public.prune_audit_events(10, now())`.execute(worker),
			).rejects.toThrow(/does not exist/);
			await expect(
				sql`select public.prune_audit_events(now())`.execute(worker),
			).rejects.toThrow(/does not exist/);
			// The most it can do is the batch size, which only limits the old rows.
			await sql`select public.prune_audit_events(10000)`.execute(worker);
			expect(await ages()).toEqual([10, 364]);
			await expect(worker.deleteFrom("audit_events").execute()).rejects.toThrow(
				/permission denied/,
			);
		});

		test("the daily sweep deletes nothing while the retention hold is on (SPEC.md section 24.11)", async () => {
			await addEvent(400);
			await addEvent(1);
			await tdb.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 600, audit_retention_hold: true })
				.onConflict((oc) => oc.column("id").doUpdateSet({ audit_retention_hold: true }))
				.execute();
			const { logger, lines } = collectingLogger();
			try {
				await createAuditRetention({ db: worker, logger })();
				expect(await ages()).toEqual([1, 400]);
				expect(lines.map((l) => l.msg)).toEqual([
					"audit retention is on hold; no audit rows were deleted",
				]);

				await tdb.db
					.updateTable("settings")
					.set({ audit_retention_hold: false })
					.execute();
				await createAuditRetention({ db: worker, logger })();
				expect(await ages()).toEqual([1]);
			} finally {
				await tdb.db
					.updateTable("settings")
					.set({ audit_retention_hold: false })
					.execute();
			}
		});

		test("the function itself deletes nothing while the retention hold is on, so the worker cannot get past the hold (SPEC.md sections 24.9, 24.11)", async () => {
			await addEvent(400);
			await addEvent(1);
			const call = async () =>
				(
					await sql<{
						n: number;
					}>`select public.prune_audit_events(10000) as n`.execute(worker)
				).rows[0]?.n;
			await tdb.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 600, audit_retention_hold: true })
				.onConflict((oc) => oc.column("id").doUpdateSet({ audit_retention_hold: true }))
				.execute();
			try {
				expect(await call()).toBe(0);
				expect(await ages()).toEqual([1, 400]);

				await tdb.db
					.updateTable("settings")
					.set({ audit_retention_hold: false })
					.execute();
				expect(await call()).toBe(1);
				expect(await ages()).toEqual([1]);
			} finally {
				await tdb.db
					.updateTable("settings")
					.set({ audit_retention_hold: false })
					.execute();
			}
		});

		test("a hold committed while a batch waits on the settings row stops that batch (SPEC.md sections 24.9, 24.11)", async () => {
			await addEvent(400);
			await addEvent(1);
			await tdb.db
				.insertInto("settings")
				.values({ id: 1, shutdown_grace_seconds: 600, audit_retention_hold: false })
				.onConflict((oc) =>
					oc.column("id").doUpdateSet({ audit_retention_hold: false }),
				)
				.execute();
			let settled = false;
			let prune: Promise<number | undefined> | undefined;
			try {
				// The administrator's switch, on its own connection: it locks the
				// row, turns the hold on, and commits only after the batch started.
				await tdb.db.transaction().execute(async (trx) => {
					await trx
						.selectFrom("settings")
						.select("id")
						.where("id", "=", 1)
						.forUpdate()
						.execute();
					await trx
						.updateTable("settings")
						.set({ audit_retention_hold: true })
						.where("id", "=", 1)
						.execute();
					prune = sql<{ n: number }>`select public.prune_audit_events(10000) as n`
						.execute(worker)
						.then((r) => r.rows[0]?.n)
						.finally(() => {
							settled = true;
						});
					await new Promise((resolve) => setTimeout(resolve, 300));
					// The batch waits on the row rather than reading the hold before it commits.
					expect(settled).toBe(false);
				});
				expect(await prune).toBe(0);
				expect(await ages()).toEqual([1, 400]);
			} finally {
				await prune?.catch(() => undefined);
				await tdb.db
					.updateTable("settings")
					.set({ audit_retention_hold: false })
					.execute();
			}
		});

		test("deletes every old row when the batch size is zero", async () => {
			for (let n = 0; n < 4; n++) await addEvent(400 + n);
			await addEvent(1);

			expect(await pruneAuditEvents(worker, 0)).toBe(4);
			expect(await ages()).toEqual([1]);
		});

		test("deletes every old row when the batch size is above the 10000 clamp", async () => {
			await sql`insert into audit_events (actor, target, action, result, at)
				select 'actor', 'target', 'auth.login', 'ok', now() - interval '400 days'
				from generate_series(1, 10005)`.execute(tdb.db);
			await addEvent(1);

			expect(await pruneAuditEvents(worker, 20_000)).toBe(10_005);
			expect(await ages()).toEqual([1]);
		});

		test("is locked down: definer rights owned by the table owner, a fixed search path, only the worker may run it", async () => {
			const { rows } = await sql<{
				secdef: boolean;
				config: string[];
				owner: string;
				table_owner: string;
				owner_is_super: boolean;
				body: string;
				grantees: string[];
			}>`select p.prosecdef as secdef, p.proconfig as config,
					o.rolname as owner, t.rolname as table_owner, o.rolsuper as owner_is_super,
					p.prosrc as body,
					array(select coalesce(g.rolname::text, 'PUBLIC')
						from aclexplode(p.proacl) a
						left join pg_roles g on g.oid = a.grantee
						where a.privilege_type = 'EXECUTE') as grantees
				from pg_proc p
				join pg_roles o on o.oid = p.proowner
				join pg_class c on c.relname = 'audit_events' and c.relkind = 'r'
				join pg_roles t on t.oid = c.relowner
				where p.proname = 'prune_audit_events'`.execute(tdb.db);
			expect(rows).toHaveLength(1);
			const fn = rows[0];
			expect(fn?.secdef).toBe(true);
			expect(fn?.config).toEqual(["search_path=pg_catalog, public, pg_temp"]);
			expect(fn?.owner).toBe(owner);
			expect(fn?.owner).toBe(fn?.table_owner);
			expect(fn?.owner_is_super).toBe(false);
			expect(fn?.body).toContain("public.audit_events");
			// The owner always holds EXECUTE; the worker is the only other holder.
			expect([...(fn?.grantees ?? [])].sort()).toEqual([owner, role].sort());
		});

		test("the daily sweep logs the count and nothing from the rows", async () => {
			await addEvent(366, "secret-actor");
			const { logger, lines } = collectingLogger();

			const stop = startAuditRetention({ db: worker, logger });
			await vi.waitFor(() => expect(lines.some((l) => l.deleted === 1)).toBe(true));
			stop();

			expect(JSON.stringify(lines)).not.toMatch(/secret/);
			expect(await ages()).toEqual([]);
		});
	});

	test("loses its membership in portikus even when a grant then fails", async () => {
		await sql.raw(`GRANT "${owner}" TO "${role}"`).execute(tdb.db);
		const [before, after] = grantsFor(role, owner);
		await sql.raw(before).execute(tdb.db);
		await tdb.db.connection().execute(async (conn) => {
			const failing = after.replace(
				"COMMIT;",
				"GRANT SELECT ON no_such_table TO x; COMMIT;",
			);
			await expect(sql.raw(failing).execute(conn)).rejects.toThrow(/no_such_table/);
			await sql`ROLLBACK`.execute(conn);
		});
		const member = await sql<{ n: number }>`
			select count(*)::int as n from pg_auth_members m
			join pg_roles g on g.oid = m.roleid join pg_roles w on w.oid = m.member
			where g.rolname = ${owner} and w.rolname = ${role}`.execute(tdb.db);
		expect(member.rows[0]?.n).toBe(0);
		// Run again with no membership left: nothing to revoke, and no error.
		await sql.raw(before).execute(tdb.db);
	});
});
