import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { STOP_FAILED_ERROR_CODE } from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { LightMyRequestResponse } from "fastify";
import { beforeEach, expect, vi } from "vitest";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

let alice: CookieJar;

const world = useApiWorld();

beforeEach(async () => {
	alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
});

function post(
	url: string,
	jar: CookieJar,
	payload?: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
	return world.app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
}

function get(url: string, jar: CookieJar): Promise<LightMyRequestResponse> {
	return world.app.inject({
		method: "GET",
		url,
		headers: { cookie: jar.cookieHeader() },
	});
}

dbTest("POST /workspaces without a session is 401", async () => {
	const res = await world.app.inject({
		method: "POST",
		url: "/workspaces",
		headers: { "sec-fetch-site": "same-origin" },
	});
	expect(res.statusCode).toBe(401);
	expect(res.json().code).toBe("UNAUTHORIZED");
});

dbTest("POST /workspaces creates a workspace owned by the session user", async () => {
	const me = (await get("/auth/me", alice)).json();
	const res = await post("/workspaces", alice);

	expect(res.statusCode).toBe(201);
	const body = res.json();
	expect(body.ownerUserId).toBe(me.id);
	expect(body.state).toBe("provisioning");
	expect(body.desiredState).toBe("stopped");
	expect(body.incusInstanceName).toMatch(/^ws-[a-f0-9]{24}$/);
	expect(body.quotaConfig).toEqual({ homeGiB: 25, dockerGiB: 20, recoveryGiB: 3 });
});

// SPEC.md 19.1: a new workspace's volume sizes are the site's settings, not the install's.
dbTest("POST /workspaces sizes home and Docker from the settings row", async () => {
	// The worker seeds this row in production.
	await world.db
		.insertInto("settings")
		.values({
			id: 1,
			shutdown_grace_seconds: 600,
			workspace_home_gib: 40,
			workspace_docker_gib: 30,
		})
		.execute();
	const res = await post("/workspaces", alice);
	expect(res.statusCode).toBe(201);
	expect(res.json().quotaConfig).toEqual({
		homeGiB: 40,
		dockerGiB: 30,
		recoveryGiB: 3,
	});
});

dbTest("POST /workspaces rejects a body with any property", async () => {
	const res = await post("/workspaces", alice, { ownerUserId: "someone-else" });
	expect(res.statusCode).toBe(400);
	expect(res.json().code).toBe("VALIDATION_FAILED");
});

dbTest("POST /workspaces is idempotent for one user", async () => {
	const first = await post("/workspaces", alice);
	expect(first.statusCode).toBe(201);

	const second = await post("/workspaces", alice);
	expect(second.statusCode).toBe(200);
	expect(second.json().id).toBe(first.json().id);
});

dbTest("GET /workspaces/:id returns the owner's workspace", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	const res = await get(`/workspaces/${id}`, alice);
	expect(res.statusCode).toBe(200);
	expect(res.json().id).toBe(id);
	// The workspace page shares this URL, so the JSON must never be cached.
	expect(res.headers["cache-control"]).toBe("no-store");
});

dbTest("another student gets 404 for someone else's workspace", async () => {
	const id = (await post("/workspaces", alice)).json().id;

	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);

	const res = await get(`/workspaces/${id}`, bob);
	expect(res.statusCode).toBe(404);
	expect(res.json().code).toBe("WORKSPACE_NOT_FOUND");

	const start = await post(`/workspaces/${id}/start`, bob);
	expect(start.statusCode).toBe(404);
});

dbTest("an administrator may read another user's workspace", async () => {
	const id = (await post("/workspaces", alice)).json().id;

	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);

	const res = await get(`/workspaces/${id}`, carol);
	expect(res.statusCode).toBe(200);
});

dbTest("GET /workspaces/:id is 404 for an unknown id", async () => {
	const res = await get("/workspaces/00000000-0000-0000-0000-000000000000", alice);
	expect(res.statusCode).toBe(404);
	expect(res.json().code).toBe("WORKSPACE_NOT_FOUND");
});

dbTest("GET /workspaces/:id is 400 for an invalid uuid", async () => {
	const res = await get("/workspaces/not-a-uuid", alice);
	expect(res.statusCode).toBe(400);
	expect(res.json().code).toBe("VALIDATION_FAILED");
});

dbTest(
	"start, stop, and restart each give the workspace a fresh set of start retries",
	async () => {
		const id = (await post("/workspaces", alice)).json().id;
		const retries = async () =>
			(
				await world.db
					.selectFrom("workspaces")
					.select("start_retries")
					.where("id", "=", id)
					.executeTakeFirstOrThrow()
			).start_retries;
		for (const action of ["start", "stop", "restart"]) {
			await world.db
				.updateTable("workspaces")
				.set({ state: "error", start_retries: 5 })
				.where("id", "=", id)
				.execute();
			expect((await post(`/workspaces/${id}/${action}`, alice)).statusCode).toBe(202);
			expect(await retries()).toBe(0);
		}
	},
);

dbTest(
	"a new Stop clears a failed stop so the worker tries the stop again",
	async () => {
		const id = (await post("/workspaces", alice)).json().id;
		await world.db
			.updateTable("workspaces")
			.set({
				state: "error",
				desired_state: "stopped",
				error_code: STOP_FAILED_ERROR_CODE,
			})
			.where("id", "=", id)
			.execute();
		expect((await post(`/workspaces/${id}/stop`, alice)).statusCode).toBe(202);
		expect((await get(`/workspaces/${id}`, alice)).json().errorCode).toBeNull();
	},
);

dbTest("start, stop, and restart set desired_state and write audit", async () => {
	const me = (await get("/auth/me", alice)).json();
	const id = (await post("/workspaces", alice)).json().id;

	expect((await post(`/workspaces/${id}/start`, alice)).statusCode).toBe(202);
	expect((await get(`/workspaces/${id}`, alice)).json().desiredState).toBe("running");

	expect((await post(`/workspaces/${id}/stop`, alice)).statusCode).toBe(202);
	expect((await get(`/workspaces/${id}`, alice)).json().desiredState).toBe("stopped");

	expect((await post(`/workspaces/${id}/restart`, alice)).statusCode).toBe(202);
	expect((await get(`/workspaces/${id}`, alice)).json().desiredState).toBe(
		"restarting",
	);

	const audits = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("target", "=", id)
		.execute();
	const actions = audits.map((row) => row.action);
	expect(actions).toContain("workspace.provision_requested");
	expect(actions).toContain("workspace.start_requested");
	expect(actions).toContain("workspace.stop_requested");
	expect(actions).toContain("workspace.restart_requested");
	for (const row of audits) {
		expect(row.actor).toBe(`user:${me.id}`);
	}
});

dbTest("start is 404 for an unknown workspace", async () => {
	const res = await post(
		"/workspaces/00000000-0000-0000-0000-000000000000/start",
		alice,
	);
	expect(res.statusCode).toBe(404);
	expect(res.json().code).toBe("WORKSPACE_NOT_FOUND");
});

dbTest("activeConnections excludes stale rows", async () => {
	const id = (await post("/workspaces", alice)).json().id;

	const staleTime = new Date(Date.now() - 70 * 1000).toISOString();
	await world.db
		.insertInto("workspace_connections")
		.values({
			id: crypto.randomUUID(),
			workspace_id: id,
			last_seen_at: staleTime,
		})
		.execute();
	await world.db
		.insertInto("workspace_connections")
		.values({ id: crypto.randomUUID(), workspace_id: id })
		.execute();

	expect((await get(`/workspaces/${id}`, alice)).json().activeConnections).toBe(1);
});

dbTest("the removed connection routes are gone", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	const res = await post(`/workspaces/${id}/connections`, alice);
	expect(res.statusCode).toBe(404);
});

// --- workspace label (BROWSER-HANDLING.md section 8) ---

dbTest("a new workspace is labelled after the login username", async () => {
	const created = await post("/workspaces", alice);
	expect(created.json().label).toBe("alice");

	const row = await world.db
		.selectFrom("workspaces")
		.select("label")
		.where("id", "=", created.json().id)
		.executeTakeFirstOrThrow();
	expect(row.label).toBe("alice");
});

dbTest("a label collision gets a numbered suffix", async () => {
	await post("/workspaces", alice);

	// Bob's provider hands back a username that reduces to the same label.
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	await world.db
		.updateTable("users")
		.set({ preferred_username: "alice" })
		.where("oidc_subject", "=", "bob")
		.execute();

	expect((await post("/workspaces", bob)).json().label).toBe("alice-2");
});

dbTest("a workspace gets the fallback label when the claim is missing", async () => {
	await world.db
		.updateTable("users")
		.set({ preferred_username: null })
		.where("oidc_subject", "=", "alice")
		.execute();

	expect((await post("/workspaces", alice)).json().label).toMatch(/^ws-[0-9a-f]{8}$/);
});

dbTest("an archived workspace refuses start and restart but still stops", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	await world.db
		.updateTable("workspaces")
		.set({ archived_at: new Date().toISOString() })
		.where("id", "=", id)
		.execute();

	for (const action of ["start", "restart"]) {
		const res = await post(`/workspaces/${id}/${action}`, alice);
		expect(res.statusCode).toBe(409);
		expect(res.json().code).toBe("WORKSPACE_ARCHIVED");
	}
	expect((await post(`/workspaces/${id}/stop`, alice)).statusCode).toBe(202);

	const row = await world.db
		.selectFrom("workspaces")
		.select("desired_state")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	expect(row.desired_state).toBe("stopped");
});

// ── The per-user lifecycle limit (ADR 0034 rulings 16 and 17) ──

dbTest("start, stop and restart share a limit of 20 a minute per user", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	const paths = ["start", "stop", "restart"];
	for (let i = 0; i < 20; i++) {
		const res = await post(`/workspaces/${id}/${paths[i % 3]}`, alice);
		expect(res.statusCode).not.toBe(429);
	}
	const refused = await post(`/workspaces/${id}/start`, alice);
	expect(refused.statusCode).toBe(429);
	expect(refused.json().code).toBe("RATE_LIMITED");
	expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
	// Reading the workspace is not limited.
	expect((await get(`/workspaces/${id}`, alice)).statusCode).toBe(200);

	// Another student has a count of their own.
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	const bobs = (await post("/workspaces", bob)).json().id;
	expect((await post(`/workspaces/${bobs}/start`, bob)).statusCode).not.toBe(429);
});

// --- Keep running until ---

function keepRunning(
	id: string,
	jar: CookieJar,
	method: "PUT" | "DELETE",
	payload?: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
	return world.app.inject({
		method,
		url: `/workspaces/${id}/keep-running`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		...(payload ? { payload } : {}),
	});
}

const inHours = (hours: number) =>
	new Date(Date.now() + hours * 3_600_000).toISOString();

async function keepRunningAudits(id: string) {
	const rows = await world.db
		.selectFrom("audit_events")
		.select(["action", "metadata"])
		.where("target", "=", id)
		.where("action", "like", "workspace.keep_running%")
		.orderBy("id")
		.execute();
	return rows.map((row) => [row.action, row.metadata]);
}

dbTest(
	"the owner sets a hold, which answers Still working? and is audited",
	async () => {
		const id = (await post("/workspaces", alice)).json().id;
		await world.db
			.updateTable("workspaces")
			.set({ idle_stop_at: inHours(0.05) })
			.where("id", "=", id)
			.execute();
		const until = inHours(8);

		const res = await keepRunning(id, alice, "PUT", { until });

		expect(res.statusCode).toBe(200);
		expect(res.json()).toMatchObject({
			keepRunningUntil: until,
			keepRunningMaxHours: 12,
			idleStopAt: null,
		});
		expect(await keepRunningAudits(id)).toEqual([
			["workspace.keep_running_set", { until, previousUntil: null }],
		]);
	},
);

dbTest("a hold must be ahead of now and within the cap", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	for (const until of [inHours(-1), inHours(12.1)]) {
		const res = await keepRunning(id, alice, "PUT", { until });
		expect(res.statusCode).toBe(400);
		expect(res.json().code).toBe("VALIDATION_FAILED");
	}
	expect((await keepRunning(id, alice, "PUT", {})).statusCode).toBe(400);
	expect(await keepRunningAudits(id)).toEqual([]);
});

dbTest(
	"a hold a few seconds past the cap is clamped to the cap; minutes past is refused",
	async () => {
		const id = (await post("/workspaces", alice)).json().id;
		const now = new Date("2026-10-01T12:00:00.000Z");
		vi.useFakeTimers({ toFake: ["Date"], now });
		try {
			const cap = now.getTime() + 12 * 3_600_000;
			const ok = await keepRunning(id, alice, "PUT", {
				until: new Date(cap + 2_000).toISOString(),
			});
			expect(ok.statusCode).toBe(200);
			expect(ok.json().keepRunningUntil).toBe(new Date(cap).toISOString());
			const row = await world.db
				.selectFrom("workspaces")
				.select("keep_running_until")
				.where("id", "=", id)
				.executeTakeFirstOrThrow();
			expect(row.keep_running_until?.getTime()).toBe(cap);

			const far = await keepRunning(id, alice, "PUT", {
				until: new Date(cap + 6 * 60_000).toISOString(),
			});
			expect(far.statusCode).toBe(400);
			expect(far.json().code).toBe("VALIDATION_FAILED");
		} finally {
			vi.useRealTimers();
		}
	},
);

dbTest("a site cap of 0 refuses a hold, and a workspace override wins", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600, keep_running_max_hours: 0 })
		.execute();

	const off = await keepRunning(id, alice, "PUT", { until: inHours(1) });
	expect(off.statusCode).toBe(409);
	expect(off.json().code).toBe("KEEP_RUNNING_OFF");

	await world.db
		.updateTable("workspaces")
		.set({ guard_config: JSON.stringify({ keepRunningMaxHours: 2 }) })
		.where("id", "=", id)
		.execute();
	expect((await keepRunning(id, alice, "PUT", { until: inHours(3) })).statusCode).toBe(
		400,
	);
	const ok = await keepRunning(id, alice, "PUT", { until: inHours(2) });
	expect(ok.statusCode).toBe(200);
	expect(ok.json().keepRunningMaxHours).toBe(2);
});

dbTest("the owner ends a hold early; a second end changes nothing", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	await keepRunning(id, alice, "PUT", { until: inHours(4) });

	const ended = await keepRunning(id, alice, "DELETE");
	expect(ended.statusCode).toBe(200);
	expect(ended.json().keepRunningUntil).toBeNull();
	const again = await keepRunning(id, alice, "DELETE");
	expect(again.statusCode).toBe(200);

	const audits = await keepRunningAudits(id);
	expect(audits.map(([action]) => action)).toEqual([
		"workspace.keep_running_set",
		"workspace.keep_running_ended",
	]);
	expect(audits[1]?.[1]).toEqual({ reason: "ended_early" });
	const row = await world.db
		.selectFrom("workspaces")
		.select(["keep_running_until", "last_activity_at"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	expect(row.keep_running_until).toBeNull();
	expect(row.last_activity_at).not.toBeNull();
});

// ── Holds spend the lifecycle budget (SPEC.md 6.4, 24.13) ──

dbTest(
	"setting a hold spends the lifecycle budget; ending one never does",
	async () => {
		const id = (await post("/workspaces", alice)).json().id;
		const until = inHours(8);
		// Twenty real changes: each moves the end, so each writes and audits.
		for (let i = 0; i < 20; i++) {
			const res = await keepRunning(id, alice, "PUT", {
				until: new Date(Date.parse(until) + i * 1_000).toISOString(),
			});
			expect(res.statusCode).toBe(200);
		}
		const refused = await keepRunning(id, alice, "PUT", { until: inHours(9) });
		expect(refused.statusCode).toBe(429);
		expect(refused.json().code).toBe("RATE_LIMITED");
		expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
		expect((await keepRunningAudits(id)).length).toBe(20);

		// Start, stop and restart share the one budget.
		expect((await post(`/workspaces/${id}/start`, alice)).statusCode).toBe(429);

		// Ending the hold is never refused, even with the budget spent.
		const ended = await keepRunning(id, alice, "DELETE");
		expect(ended.statusCode).toBe(200);
		expect(ended.json().keepRunningUntil).toBeNull();
		const audits = await keepRunningAudits(id);
		expect(audits.length).toBe(21);
		expect(audits[20]?.[0]).toBe("workspace.keep_running_ended");
	},
);

dbTest("a hold equal to the stored one writes and audits nothing", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	const until = inHours(8);
	const first = await keepRunning(id, alice, "PUT", { until });
	expect(first.statusCode).toBe(200);
	const before = await world.db
		.selectFrom("workspaces")
		.select(["updated_at", "last_activity_at", "idle_stop_at"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	await world.db
		.updateTable("workspaces")
		.set({ idle_stop_at: inHours(0.05) })
		.where("id", "=", id)
		.execute();

	const same = await keepRunning(id, alice, "PUT", { until });
	expect(same.statusCode).toBe(200);
	expect(same.json().keepRunningUntil).toBe(until);

	const after = await world.db
		.selectFrom("workspaces")
		.select(["updated_at", "last_activity_at", "idle_stop_at"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	expect(after.updated_at).toEqual(before.updated_at);
	expect(after.last_activity_at).toEqual(before.last_activity_at);
	// The repeat did not answer a "Still working?" either: it touched nothing.
	expect(after.idle_stop_at).not.toBeNull();
	expect((await keepRunningAudits(id)).length).toBe(1);
});

dbTest("ending a hold that is not there writes and audits nothing", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	const before = await world.db
		.selectFrom("workspaces")
		.select(["updated_at", "last_activity_at"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	expect((await keepRunning(id, alice, "DELETE")).statusCode).toBe(200);
	const after = await world.db
		.selectFrom("workspaces")
		.select(["updated_at", "last_activity_at"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	expect(after).toEqual(before);
	expect(await keepRunningAudits(id)).toEqual([]);
});

dbTest("only the owner may set or end a hold", async () => {
	const id = (await post("/workspaces", alice)).json().id;
	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);

	const set = await keepRunning(id, bob, "PUT", { until: inHours(1) });
	expect(set.statusCode).toBe(404);
	expect(set.json().code).toBe("WORKSPACE_NOT_FOUND");
	expect((await keepRunning(id, bob, "DELETE")).statusCode).toBe(404);
	expect(await keepRunningAudits(id)).toEqual([]);
});

dbTest(
	"start, stop, and restart answer 202 once, with no reply-already-sent error logged",
	async () => {
		// The async onSend hooks delay the real send, so a handler that sends
		// without returning the reply used to be answered twice.
		const { logger, lines } = collectingLogger();
		const logged = buildTestServer(world.db, world.mock.issuer, {}, logger);
		await logged.ready();
		try {
			const jar = new CookieJar();
			await loginAs(logged, "carol", jar);
			const id = (
				await logged.inject({
					method: "POST",
					url: "/workspaces",
					headers: csrfHeaders(jar, PUBLIC_URL),
				})
			).json().id;
			for (const action of ["start", "stop", "restart"]) {
				const res = await logged.inject({
					method: "POST",
					url: `/workspaces/${id}/${action}`,
					headers: csrfHeaders(jar, PUBLIC_URL),
				});
				expect(res.statusCode).toBe(202);
				expect(res.json()).toEqual({ ok: true });
			}
			const text = lines.map((line) => JSON.stringify(line)).join("\n");
			expect(text).not.toContain("Reply was already sent");
			expect(text).not.toContain("ERR_HTTP_HEADERS_SENT");
			expect(lines.filter((line) => line.level === "error")).toEqual([]);
			expect(lines.filter((line) => line.status === 500)).toEqual([]);
		} finally {
			await logged.close();
		}
	},
);
