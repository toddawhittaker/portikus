import { randomBytes } from "node:crypto";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { AuditEvent, EndSessionsResponse, IncidentSettings } from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { beforeEach, expect, vi } from "vitest";
import { createPreviewLookupCache, createPreviewSession } from "../preview/store.js";
import { localAdministrator, proveStepUp, sendAs } from "../testing/step-up.js";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The incident actions (SPEC.md sections 5.1, 5.3, 20.1 and 24.11): audit
 * export, the audit retention hold, end every session and staff only.
 */

/** Lets a test make the audit query fail after some batches, as a dropped database would. */
const queries = vi.hoisted(() => ({
	calls: 0,
	failAfter: undefined as number | undefined,
}));
vi.mock("../admin/audit-rows.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../admin/audit-rows.js")>();
	return {
		...original,
		auditRows: async (...args: Parameters<typeof original.auditRows>) => {
			queries.calls += 1;
			if (queries.failAfter !== undefined && queries.calls > queries.failAfter) {
				throw new Error("terminating connection due to administrator command");
			}
			return original.auditRows(...args);
		},
	};
});

const world = useApiWorld();

let carol: CookieJar;
let alice: CookieJar;

beforeEach(async () => {
	queries.calls = 0;
	queries.failAfter = undefined;
	carol = new CookieJar();
	alice = new CookieJar();
	await loginAs(world.app, "carol", carol);
	await loginAs(world.app, "alice", alice);
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 900 })
		.execute();
	await world.db.deleteFrom("audit_events").execute();
});

async function idOf(subject: string): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	return row.id;
}

function send(
	jar: CookieJar,
	method: "POST" | "PUT",
	url: string,
	payload: object = {},
) {
	return world.app.inject({
		method,
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
}

async function auditOf(action: string) {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "result", "metadata"])
		.where("action", "=", action)
		.orderBy("id")
		.execute();
}

async function incident(jar: CookieJar = carol) {
	const res = await world.app.inject({
		method: "GET",
		url: "/admin/incident",
		headers: { cookie: jar.cookieHeader() },
	});
	return res;
}

function lines(body: string): AuditEvent[] {
	return body
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => AuditEvent.parse(JSON.parse(line)));
}

const ACTIONS = [
	{ method: "POST", url: "/admin/audit/export", purpose: "audit_export", body: {} },
	{
		method: "PUT",
		url: "/admin/incident/audit-hold",
		purpose: "audit_hold",
		body: { on: true },
	},
	{
		method: "POST",
		url: "/admin/incident/end-sessions",
		purpose: "end_sessions",
		body: {},
	},
	{
		method: "PUT",
		url: "/admin/incident/staff-only",
		purpose: "staff_only",
		body: { on: true },
	},
] as const;

dbTest("only an administrator reads the switches, and both start off", async () => {
	expect(
		(await world.app.inject({ method: "GET", url: "/admin/incident" })).statusCode,
	).toBe(401);
	expect((await incident(alice)).statusCode).toBe(403);
	const res = await incident();
	expect(res.statusCode).toBe(200);
	expect(res.headers["cache-control"]).toBe("no-store");
	expect(IncidentSettings.parse(res.json())).toEqual({
		auditRetentionHold: false,
		staffOnly: false,
	});
});

dbTest("a student or a signed-out caller reaches no incident action", async () => {
	for (const action of ACTIONS) {
		expect((await send(alice, action.method, action.url, action.body)).statusCode).toBe(
			403,
		);
		const anonymous = await world.app.inject({
			method: action.method,
			url: action.url,
			headers: { origin: new URL(PUBLIC_URL).origin },
			payload: action.body,
		});
		expect(anonymous.statusCode).toBe(401);
	}
	expect(await world.db.selectFrom("audit_events").select("id").execute()).toEqual([]);
});

dbTest(
	"each action needs a proof made for it, every time (SPEC.md section 5.3)",
	async () => {
		const admin = await localAdministrator(world.app, world.db);
		for (const action of ACTIONS) {
			// Enrolling just now opened a window, which is not enough.
			const refused = await sendAs(
				world.app,
				admin.jar,
				action.method,
				action.url,
				action.body,
			);
			expect(refused.statusCode).toBe(403);
			expect(refused.json()).toMatchObject({
				code: "STEP_UP_REQUIRED",
				stepUp: { kind: "every_time", purpose: action.purpose },
			});
			// A proof made for another every-time action does not count.
			await proveStepUp(world.app, admin, "root_shell");
			expect(
				(await sendAs(world.app, admin.jar, action.method, action.url, action.body))
					.statusCode,
			).toBe(403);
			await proveStepUp(world.app, admin, action.purpose);
			const done = await sendAs(
				world.app,
				admin.jar,
				action.method,
				action.url,
				action.body,
			);
			expect(done.statusCode, done.body).toBeLessThan(300);
			// A proof works once.
			const again = await sendAs(
				world.app,
				admin.jar,
				action.method,
				action.url,
				action.body,
			);
			expect(again.json().code).toBe("STEP_UP_REQUIRED");
		}
	},
);

dbTest(
	"the export streams every matching row as JSON Lines, newest first",
	async () => {
		const aliceId = await idOf("alice");
		const rows = Array.from({ length: 2300 }, (_, i) => ({
			actor: "worker",
			target: aliceId,
			action: i % 2 === 0 ? "workspace.started" : "user.disabled",
			result: "ok",
			metadata: JSON.stringify({ n: i }),
		}));
		await world.db.insertInto("audit_events").values(rows).execute();

		const res = await send(carol, "POST", "/admin/audit/export", {});
		expect(res.statusCode, res.body).toBe(200);
		expect(res.headers["content-type"]).toMatch(/^application\/x-ndjson/);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["content-disposition"]).toMatch(
			/^attachment; filename="portikus-audit-\d{4}-\d{2}-\d{2}\.jsonl"$/,
		);
		const events = lines(res.body);
		// Every seeded row, plus the export's own row, written before the stream.
		expect(events).toHaveLength(2301);
		expect(events[0]?.action).toBe("audit.exported");
		const ids = events.map((event) => event.id);
		expect(ids).toEqual([...ids].sort((a, b) => b - a));
		expect(new Set(ids).size).toBe(ids.length);
		expect(events.at(-1)?.metadata).toEqual({ n: 0 });
		expect(events[1]?.targetName).toBe("Alice Student");
	},
);

dbTest(
	"an export that fails part way ends as a broken download, not a clean 200",
	async () => {
		const aliceId = await idOf("alice");
		await world.db
			.insertInto("audit_events")
			.values(
				Array.from({ length: 1500 }, () => ({
					actor: "worker",
					target: aliceId,
					action: "workspace.started",
					result: "ok",
				})),
			)
			.execute();
		// The first batch goes out; the second query fails.
		queries.failAfter = 1;
		const base = await world.app.listen({ port: 0, host: "127.0.0.1" });
		const res = await fetch(`${base}/admin/audit/export`, {
			method: "POST",
			headers: {
				...csrfHeaders(carol, PUBLIC_URL),
				"content-type": "application/json",
			},
			body: "{}",
		});
		// The headers had gone, so the status is 200; the body must not end cleanly.
		expect(res.status).toBe(200);
		const reader = res.body?.getReader();
		let received = 0;
		const drain = async () => {
			for (;;) {
				const chunk = await reader?.read();
				if (!chunk || chunk.done) return;
				received += chunk.value.length;
			}
		};
		await expect(drain()).rejects.toThrow();
		// Part of the file did arrive, so a client that ignored the break would keep it.
		expect(received).toBeGreaterThan(0);
	},
);

dbTest("the export keeps the Audit tab's filter and records it", async () => {
	const aliceId = await idOf("alice");
	const carolId = await idOf("carol");
	await world.db
		.insertInto("audit_events")
		.values([
			{ actor: "worker", target: aliceId, action: "workspace.started", result: "ok" },
			{ actor: "worker", target: carolId, action: "workspace.started", result: "ok" },
			{ actor: "worker", target: aliceId, action: "user.disabled", result: "ok" },
		])
		.execute();

	const res = await send(carol, "POST", "/admin/audit/export", {
		user: aliceId,
		action: "workspace.",
	});
	expect(res.statusCode).toBe(200);
	const events = lines(res.body);
	expect(events.map((event) => [event.target, event.action])).toEqual([
		[aliceId, "workspace.started"],
	]);
	expect(await auditOf("audit.exported")).toEqual([
		{
			actor: `user:${carolId}`,
			target: "audit",
			result: "ok",
			metadata: { filter: { user: aliceId, action: "workspace." } },
		},
	]);
});

dbTest(
	"an export with a filter the tab cannot make is refused and not recorded",
	async () => {
		for (const body of [{ before: 10 }, { user: "not-a-uuid" }, { other: 1 }]) {
			expect((await send(carol, "POST", "/admin/audit/export", body)).statusCode).toBe(
				400,
			);
		}
		expect(await auditOf("audit.exported")).toEqual([]);
	},
);

dbTest.each([
	["audit-hold", "auditRetentionHold", "settings.audit_hold_updated"],
	["staff-only", "staffOnly", "settings.staff_only_updated"],
] as const)(
	"the %s switch is saved and audited both ways",
	async (path, field, action) => {
		const carolId = await idOf("carol");
		const url = `/admin/incident/${path}`;
		expect((await send(carol, "PUT", url, { on: true })).statusCode).toBe(204);
		expect((await incident()).json()[field]).toBe(true);
		// Already on: nothing changes and nothing is recorded.
		expect((await send(carol, "PUT", url, { on: true })).statusCode).toBe(204);
		expect((await send(carol, "PUT", url, { on: false })).statusCode).toBe(204);
		expect((await incident()).json()[field]).toBe(false);
		expect(await auditOf(action)).toEqual([
			{
				actor: `user:${carolId}`,
				target: "settings",
				result: "ok",
				metadata: { from: false, to: true },
			},
			{
				actor: `user:${carolId}`,
				target: "settings",
				result: "ok",
				metadata: { from: true, to: false },
			},
		]);
		expect((await send(carol, "PUT", url, { on: "yes" })).statusCode).toBe(400);
		expect((await send(carol, "PUT", url, {})).statusCode).toBe(400);
	},
);

dbTest("a switch is not saved before the platform settings exist", async () => {
	await world.db.deleteFrom("settings").execute();
	expect((await incident()).json()).toEqual({
		auditRetentionHold: false,
		staffOnly: false,
	});
	const res = await send(carol, "PUT", "/admin/incident/staff-only", { on: true });
	expect(res.statusCode).toBe(404);
	expect(await auditOf("settings.staff_only_updated")).toEqual([]);
});

dbTest(
	"staff only turns students away with a clear message while staff work (SPEC.md section 5.1)",
	async () => {
		expect(
			(await send(carol, "PUT", "/admin/incident/staff-only", { on: true })).statusCode,
		).toBe(204);
		const refused = await world.app.inject({
			method: "GET",
			url: "/workspaces",
			headers: { cookie: alice.cookieHeader() },
		});
		expect(refused.statusCode).toBe(403);
		expect(refused.json()).toEqual({
			code: "STAFF_ONLY",
			message:
				"Portikus is open to staff only right now. Your work is kept. Try again later.",
		});
		const me = await world.app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: alice.cookieHeader() },
		});
		expect(me.statusCode).toBe(200);
		expect(me.json()).toMatchObject({ role: "student", staffOnly: true });
		// A student who signs in while it is on meets the same gate.
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		const bobRes = await world.app.inject({
			method: "GET",
			url: "/workspaces",
			headers: { cookie: bob.cookieHeader() },
		});
		expect(bobRes.json().code).toBe("STAFF_ONLY");

		const staff = await world.app.inject({
			method: "GET",
			url: "/admin/users",
			headers: { cookie: carol.cookieHeader() },
		});
		expect(staff.statusCode).toBe(200);
		const carolMe = await world.app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: carol.cookieHeader() },
		});
		expect(carolMe.json().staffOnly).toBe(false);
	},
);

dbTest(
	"end every session forgets the gateway's cached preview lookups, so an ended preview stops at once (SPEC.md section 5.3)",
	async () => {
		const aliceId = await idOf("alice");
		const workspace = await send(alice, "POST", "/workspaces");
		const session = await world.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", aliceId)
			.executeTakeFirstOrThrow();
		const token = await createPreviewSession(world.db, {
			userId: aliceId,
			sessionId: session.id,
			workspaceId: workspace.json().id as string,
			port: 3000,
			previewHost: "x.preview.localhost",
		});
		// The gateway's cache in this process, holding alice's live preview.
		const lookups = createPreviewLookupCache(world.db, { PRESENCE_TTL_SECONDS: 60 });
		expect((await lookups.get(token)).user?.id).toBe(aliceId);
		expect(lookups.size).toBe(1);

		const res = await send(carol, "POST", "/admin/incident/end-sessions");
		expect(res.statusCode, res.body).toBe(200);

		expect(lookups.size).toBe(0);
		expect((await lookups.get(token)).session).toBeNull();
	},
);

dbTest(
	"end every session ends all but the caller's, revokes their previews and keeps API keys",
	async () => {
		const aliceId = await idOf("alice");
		const carolId = await idOf("carol");
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);
		const carolElsewhere = new CookieJar();
		await loginAs(world.app, "carol", carolElsewhere);
		const workspace = await send(alice, "POST", "/workspaces");
		const workspaceId = workspace.json().id as string;
		const sessions = await world.db
			.selectFrom("sessions")
			.select(["id", "user_id"])
			.execute();
		const ownSession = await world.app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: carol.cookieHeader() },
		});
		expect(ownSession.statusCode).toBe(200);
		for (const session of sessions) {
			await world.db
				.insertInto("preview_sessions")
				.values({
					token_hash: `hash-${randomBytes(8).toString("hex")}`,
					user_id: session.user_id,
					session_id: session.id,
					workspace_id: workspaceId,
					port: 3000,
					preview_host: "x.preview.localhost",
				})
				.execute();
		}
		await world.db
			.insertInto("api_keys")
			.values({
				user_id: carolId,
				name: "laptop",
				token_hash: randomBytes(32).toString("hex"),
				display_prefix: "pk_test",
			})
			.execute();

		const res = await send(carol, "POST", "/admin/incident/end-sessions");
		expect(res.statusCode, res.body).toBe(200);
		// alice, bob and carol's other browser.
		expect(EndSessionsResponse.parse(res.json())).toEqual({
			sessions: sessions.length - 1,
			previewSessions: sessions.length - 1,
		});

		const left = await world.db.selectFrom("sessions").select("user_id").execute();
		expect(left).toEqual([{ user_id: carolId }]);
		const live = await world.db
			.selectFrom("preview_sessions")
			.select("user_id")
			.where("revoked_at", "is", null)
			.execute();
		expect(live).toEqual([{ user_id: carolId }]);
		for (const jar of [alice, bob, carolElsewhere]) {
			const me = await world.app.inject({
				method: "GET",
				url: "/auth/me",
				headers: { cookie: jar.cookieHeader() },
			});
			expect(me.statusCode).toBe(401);
		}
		const still = await world.app.inject({
			method: "GET",
			url: "/admin/users",
			headers: { cookie: carol.cookieHeader() },
		});
		expect(still.statusCode).toBe(200);
		expect(
			await world.db.selectFrom("api_keys").select("revoked_at").execute(),
		).toEqual([{ revoked_at: null }]);
		expect(await auditOf("sessions.ended_all")).toEqual([
			{
				actor: `user:${carolId}`,
				target: "sessions",
				result: "ok",
				metadata: {
					sessions: sessions.length - 1,
					previewSessions: sessions.length - 1,
				},
			},
		]);
		expect(aliceId).not.toBe(carolId);
	},
);
