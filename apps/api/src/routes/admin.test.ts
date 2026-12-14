import { createApiKey, DEX_ACCOUNT_ISSUER } from "@portikus/auth";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import type { AdminUser } from "@portikus/contracts";
import {
	dbTest,
	insertTestLtiMembership,
	insertTestLtiUser,
} from "@portikus/db/testing";
import { type KyselyPlugin, sql } from "kysely";
import { expect } from "vitest";
import { failAuditFor } from "../testing/fail-audit.js";
import { buildTestServer, PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

const world = useApiWorld();

dbTest("GET /admin/workspaces without a session is 401", async () => {
	const res = await world.app.inject({ method: "GET", url: "/admin/workspaces" });
	expect(res.statusCode).toBe(401);
});

dbTest("a student is refused with 403", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	const res = await world.app.inject({
		method: "GET",
		url: "/admin/workspaces",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(res.statusCode).toBe(403);
	expect(res.json().code).toBe("FORBIDDEN");
});

dbTest("admin replies are never cached, success or refusal", async () => {
	// The admin tab pages share these URLs (SPEC.md §6.4).
	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	for (const url of ["/admin/settings", "/admin/users", "/admin/backups"]) {
		const res = await world.app.inject({
			method: "GET",
			url,
			headers: { cookie: carol.cookieHeader() },
		});
		expect(res.statusCode, url).toBeLessThan(500);
		expect(res.headers["cache-control"], url).toBe("no-store");
	}
	const anonymous = await world.app.inject({ method: "GET", url: "/admin/users" });
	expect(anonymous.headers["cache-control"]).toBe("no-store");
});

dbTest("an administrator lists every workspace", async () => {
	const alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	const aliceWorkspace = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json();

	const bob = new CookieJar();
	await loginAs(world.app, "bob", bob);
	await world.app.inject({
		method: "POST",
		url: "/workspaces",
		headers: csrfHeaders(bob, PUBLIC_URL),
	});

	const carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	const res = await world.app.inject({
		method: "GET",
		url: "/admin/workspaces",
		headers: { cookie: carol.cookieHeader() },
	});

	expect(res.statusCode).toBe(200);
	const body = res.json();
	expect(body.workspaces).toHaveLength(2);
	expect(body.workspaces[0].id).toBe(aliceWorkspace.id);
	expect(body.workspaces[0].activeConnections).toBe(0);
});

dbTest(
	"the workspace list reads the settings row once, not once per workspace",
	async () => {
		for (const name of ["alice", "bob"]) {
			const jar = new CookieJar();
			await loginAs(world.app, name, jar);
			await world.app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(jar, PUBLIC_URL),
			});
		}
		let settingsReads = 0;
		const counter: KyselyPlugin = {
			transformQuery(args) {
				if (
					args.node.kind === "SelectQueryNode" &&
					JSON.stringify(args.node.from).includes('"name":"settings"')
				) {
					settingsReads += 1;
				}
				return args.node;
			},
			transformResult: async (args) => args.result,
		};
		const counted = buildTestServer(world.db.withPlugin(counter), world.mock.issuer);
		await counted.ready();
		try {
			const carol = new CookieJar();
			await loginAs(counted, "carol", carol);
			settingsReads = 0;
			const res = await counted.inject({
				method: "GET",
				url: "/admin/workspaces",
				headers: { cookie: carol.cookieHeader() },
			});
			expect(res.statusCode).toBe(200);
			expect(res.json().workspaces).toHaveLength(2);
			expect(settingsReads).toBe(1);
		} finally {
			await counted.close();
		}
	},
);

// --- Platform settings and per-user overrides (SPEC.md §6.4) ---

/** Seed the single settings row the worker normally writes at startup. */
async function seedSettings(seconds = 600): Promise<void> {
	await world.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: seconds })
		.execute();
}

async function adminJar(): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(world.app, "carol", jar);
	return jar;
}

async function studentJar(): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);
	return jar;
}

dbTest("a student is refused on every settings route", async () => {
	await seedSettings();
	const jar = await studentJar();
	const cookie = { cookie: jar.cookieHeader() };
	const write = csrfHeaders(jar, PUBLIC_URL);

	const calls = [
		await world.app.inject({ method: "GET", url: "/admin/settings", headers: cookie }),
		await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: write,
			payload: { shutdownGraceSeconds: 60 },
		}),
		await world.app.inject({ method: "GET", url: "/admin/users", headers: cookie }),
		await world.app.inject({
			method: "PUT",
			url: `/admin/users/${crypto.randomUUID()}/settings`,
			headers: write,
			payload: { shutdownGraceSeconds: 60 },
		}),
	];

	for (const res of calls) {
		expect(res.statusCode).toBe(403);
		expect(res.json().code).toBe("FORBIDDEN");
	}
});

dbTest("GET /admin/settings is 404 before the worker seeds", async () => {
	const jar = await adminJar();
	const res = await world.app.inject({
		method: "GET",
		url: "/admin/settings",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(res.statusCode).toBe(404);
	expect(res.json().code).toBe("NOT_FOUND");
});

dbTest("an administrator reads and changes the grace period", async () => {
	await seedSettings(600);
	const jar = await adminJar();

	const before = await world.app.inject({
		method: "GET",
		url: "/admin/settings",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(before.statusCode).toBe(200);
	expect(before.json().shutdownGraceSeconds).toBe(600);

	const put = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: 0 },
	});
	expect(put.statusCode).toBe(200);
	expect(put.json().shutdownGraceSeconds).toBe(0);
	expect(put.json().updatedAt).not.toBeNull();

	const after = await world.app.inject({
		method: "GET",
		url: "/admin/settings",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(after.json().shutdownGraceSeconds).toBe(0);

	const audits = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "settings.shutdown_grace_updated")
		.execute();
	expect(audits).toHaveLength(1);
	expect(audits[0]?.target).toBe("settings");
	expect(audits[0]?.metadata).toMatchObject({ from: 600, to: 0 });
});

dbTest("PUT /admin/settings rejects bad bodies", async () => {
	await seedSettings();
	const jar = await adminJar();

	for (const payload of [
		{ shutdownGraceSeconds: -1 },
		{ shutdownGraceSeconds: 1.5 },
		{ shutdownGraceSeconds: "600" },
		{ shutdownGraceSeconds: 600, extra: true },
		{},
	]) {
		const res = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload,
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().code).toBe("VALIDATION_FAILED");
	}
});

// --- The runtime log level (ADR 0012, SPEC.md §25.6) ---

dbTest("the log level starts unset and can be set and cleared", async () => {
	await seedSettings();
	const jar = await adminJar();

	const before = await world.app.inject({
		method: "GET",
		url: "/admin/settings",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(before.json().logLevel).toBeNull();

	const set = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { logLevel: "debug" },
	});
	expect(set.statusCode).toBe(200);
	expect(set.json().logLevel).toBe("debug");
	// The grace period was not named, so it is untouched.
	expect(set.json().shutdownGraceSeconds).toBe(600);

	const cleared = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { logLevel: null },
	});
	expect(cleared.statusCode).toBe(200);
	expect(cleared.json().logLevel).toBeNull();

	const audits = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "settings.log_level_updated")
		.orderBy("id")
		.execute();
	expect(audits).toHaveLength(2);
	expect(audits[0]?.metadata).toMatchObject({ from: null, to: "debug" });
	expect(audits[1]?.metadata).toMatchObject({ from: "debug", to: null });
});

dbTest("both settings change together, each with its audit row", async () => {
	await seedSettings(600);
	const jar = await adminJar();

	const res = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: 30, logLevel: "warn" },
	});
	expect(res.statusCode).toBe(200);
	expect(res.json()).toMatchObject({ shutdownGraceSeconds: 30, logLevel: "warn" });

	const actions = (
		await world.db
			.selectFrom("audit_events")
			.select("action")
			.where("target", "=", "settings")
			.execute()
	).map((row) => row.action);
	expect(actions.sort()).toEqual([
		"settings.log_level_updated",
		"settings.shutdown_grace_updated",
	]);
});

dbTest(
	"a full save writes no audit row for a grace or level left as it was",
	async () => {
		await seedSettings(600);
		const jar = await adminJar();
		const set = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { logLevel: "warn" },
		});
		expect(set.statusCode).toBe(200);
		await world.db.deleteFrom("audit_events").execute();

		const res = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { shutdownGraceSeconds: 600, logLevel: "warn", idleStopMinutes: 45 },
		});
		expect(res.statusCode).toBe(200);
		const actions = (
			await world.db
				.selectFrom("audit_events")
				.select("action")
				.where("target", "=", "settings")
				.execute()
		).map((row) => row.action);
		expect(actions).toEqual(["settings.idle_stop_updated"]);
	},
);

dbTest("a request that changes nothing or names a bad level is 400", async () => {
	await seedSettings();
	const jar = await adminJar();

	for (const payload of [{}, { logLevel: "verbose" }, { logLevel: 3 }]) {
		const res = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload,
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().code).toBe("VALIDATION_FAILED");
	}
});

dbTest("an administrator lists users and sets an override", async () => {
	const student = new CookieJar();
	await loginAs(world.app, "alice", student);
	const jar = await adminJar();

	const list = await world.app.inject({
		method: "GET",
		url: "/admin/users",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(list.statusCode).toBe(200);
	const users = list.json().users as Array<Record<string, unknown>>;
	expect(users.length).toBe(2);
	const alice = users.find((u) => u.displayName === "Alice Student");
	expect(alice?.shutdownGraceSeconds).toBeNull();

	const put = await world.app.inject({
		method: "PUT",
		url: `/admin/users/${alice?.id}/settings`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: 0 },
	});
	expect(put.statusCode).toBe(200);
	expect(put.json().shutdownGraceSeconds).toBe(0);

	const cleared = await world.app.inject({
		method: "PUT",
		url: `/admin/users/${alice?.id}/settings`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: null },
	});
	expect(cleared.json().shutdownGraceSeconds).toBeNull();

	const audits = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "user.shutdown_grace_updated")
		.execute();
	expect(audits).toHaveLength(2);
	expect(audits[0]?.target).toBe(alice?.id);
	expect(audits[0]?.metadata).toMatchObject({ from: null, to: 0 });
	expect(audits[1]?.metadata).toMatchObject({ from: 0, to: null });
});

dbTest("an unknown user id is 404 and a bad body is 400", async () => {
	const jar = await adminJar();

	const missing = await world.app.inject({
		method: "PUT",
		url: `/admin/users/${crypto.randomUUID()}/settings`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: 60 },
	});
	expect(missing.statusCode).toBe(404);
	expect(missing.json().code).toBe("NOT_FOUND");

	const badId = await world.app.inject({
		method: "PUT",
		url: "/admin/users/not-a-uuid/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: 60 },
	});
	expect(badId.statusCode).toBe(400);

	const badBody = await world.app.inject({
		method: "PUT",
		url: `/admin/users/${crypto.randomUUID()}/settings`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { shutdownGraceSeconds: -1 },
	});
	expect(badBody.statusCode).toBe(400);
	expect(badBody.json().code).toBe("VALIDATION_FAILED");
});

// --- Accounts: markers, disable and enable (SPEC.md §20.1) ---

dbTest("a student gets 403 on every /admin route", async () => {
	// Collect the routes as the server registers them, so a new admin route
	// cannot be left out of this table.
	const probe = buildTestServer(world.db, world.mock.issuer);
	const routes: { method: string; url: string }[] = [];
	probe.addHook("onRoute", (route) => {
		const methods = Array.isArray(route.method) ? route.method : [route.method];
		for (const method of methods) {
			if (route.url.startsWith("/admin") && method !== "HEAD") {
				routes.push({ method, url: route.url });
			}
		}
	});
	await probe.ready();
	try {
		const urls = routes.map((route) => `${route.method} ${route.url}`);
		for (const known of [
			"GET /admin/workspaces",
			"GET /admin/settings",
			"PUT /admin/settings",
			"GET /admin/users",
			"PUT /admin/users/:id/settings",
			"POST /admin/users/:id/disable",
			"POST /admin/users/:id/enable",
			"POST /admin/users/:id/promote",
			"POST /admin/users/:id/demote",
			"POST /admin/users/:id/make-instructor",
			"POST /admin/users/:id/remove-instructor",
			"GET /admin/workspaces/:id",
			"POST /admin/workspaces/:id/archive",
			"POST /admin/workspaces/:id/unarchive",
			"PUT /admin/workspaces/:id/quota",
		]) {
			expect(urls).toContain(known);
		}

		const jar = new CookieJar();
		await loginAs(probe, "alice", jar);
		for (const route of routes) {
			const res = await probe.inject({
				method: route.method as "GET",
				url: route.url.replace(":id", crypto.randomUUID()),
				headers: csrfHeaders(jar, PUBLIC_URL),
				...(route.method === "GET" ? {} : { payload: {} }),
			});
			expect(res.statusCode, `${route.method} ${route.url}`).toBe(403);
		}
	} finally {
		await probe.close();
	}
});

async function userId(name: string): Promise<string> {
	const row = await world.db
		.selectFrom("users")
		.select("id")
		.where("display_name", "like", `${name}%`)
		.executeTakeFirstOrThrow();
	return row.id;
}

dbTest("the account list carries identity, markers and the workspace", async () => {
	const alice = await studentJar();
	await world.app.inject({
		method: "POST",
		url: "/workspaces",
		headers: csrfHeaders(alice, PUBLIC_URL),
	});
	const carol = await adminJar();
	const now = Date.now();
	const day = 24 * 60 * 60 * 1000;
	// Two accounts share an email; the one with the older sign-in is stale.
	await world.db
		.insertInto("users")
		.values([
			{
				oidc_issuer: "https://old.example",
				oidc_subject: "bob-old",
				email: "BOB@example.edu",
				display_name: "Zed Bob Old",
				role: "student",
				last_login_at: new Date(now - 2 * day).toISOString(),
			},
			{
				oidc_issuer: "https://new.example",
				oidc_subject: "bob-new",
				email: "bob@example.edu",
				display_name: "Bob New",
				role: "student",
				last_login_at: new Date(now - day).toISOString(),
			},
			{
				oidc_issuer: "https://new.example",
				oidc_subject: "gone",
				email: "gone@example.edu",
				display_name: "Gone Student",
				role: "student",
				last_login_at: new Date(now - 31 * day).toISOString(),
			},
		])
		.execute();

	const res = await world.app.inject({
		method: "GET",
		url: "/admin/users",
		headers: { cookie: carol.cookieHeader() },
	});
	expect(res.statusCode).toBe(200);
	const users = res.json().users as AdminUser[];
	const names = users.map((user) => user.displayName);

	// The duplicates sit together even though their names sort apart.
	expect(names[names.indexOf("Bob New") + 1]).toBe("Zed Bob Old");

	const byName = new Map(users.map((user) => [user.displayName, user]));
	expect(byName.get("Bob New")?.markers).toEqual({
		disabled: false,
		archived: false,
		duplicateEmail: true,
		stale: false,
		notSignedInYet: false,
		linked: false,
	});
	expect(byName.get("Zed Bob Old")?.markers).toMatchObject({
		duplicateEmail: true,
		stale: true,
	});
	expect(byName.get("Gone Student")?.markers?.stale).toBe(true);
	expect(byName.get("Gone Student")?.workspace).toBeNull();

	const aliceRow = byName.get("Alice Student");
	expect(aliceRow?.issuer).toBe(DEX_ACCOUNT_ISSUER);
	expect(aliceRow?.preferredUsername).toBe("alice");
	expect(aliceRow?.lastLoginAt).not.toBeNull();
	expect(aliceRow?.markers?.stale).toBe(false);
	expect(aliceRow?.workspace).toMatchObject({
		state: "provisioning",
		activeConnections: 0,
		quotaConfig: { homeGiB: 25, dockerGiB: 20 },
		archivedAt: null,
		pendingOperation: null,
	});

	// The row carries a pending rebuild so it can say "Rebuilding…".
	await world.db
		.updateTable("workspaces")
		.set({ pending_operation: "rebuild" })
		.where("id", "=", aliceRow?.workspace?.id ?? "")
		.execute();
	const again = await world.app.inject({
		method: "GET",
		url: "/admin/users",
		headers: { cookie: carol.cookieHeader() },
	});
	const aliceAgain = (again.json().users as AdminUser[]).find(
		(user) => user.displayName === "Alice Student",
	);
	expect(aliceAgain?.workspace?.pendingOperation).toBe("rebuild");
	// The caps in effect: the override, else the site's from Settings (SPEC.md section 19.4).
	await seedSettings();
	await world.db
		.updateTable("workspaces")
		.set({ limits_config: JSON.stringify({ networkDownMbit: 20 }) })
		.where("id", "=", aliceRow?.workspace?.id ?? "")
		.execute();
	const third = await world.app.inject({
		method: "GET",
		url: "/admin/users",
		headers: { cookie: carol.cookieHeader() },
	});
	const thirdByName = new Map(
		(third.json().users as AdminUser[]).map((user) => [user.displayName, user]),
	);
	expect(thirdByName.get("Alice Student")?.workspace).toMatchObject({
		networkUpMbit: 10,
		networkDownMbit: 20,
		networkThrottle: null,
		// No samples were taken, so no window has figures and the host reports no volumes.
		usage: { windows: { "1": null, "5": null, "15": null }, storage: null },
	});
	expect(
		[...thirdByName.values()]
			.filter((user) => user.workspace && user.displayName !== "Alice Student")
			.every(
				(user) =>
					user.workspace?.networkUpMbit === 10 &&
					user.workspace?.networkDownMbit === 200,
			),
	).toBe(true);
});

dbTest(
	"disable signs the user out, revokes previews, stops the workspace and blocks sign-in",
	async () => {
		const alice = await studentJar();
		const workspace = (
			await world.app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(alice, PUBLIC_URL),
			})
		).json();
		const aliceId = await userId("Alice");
		await world.db
			.updateTable("workspaces")
			.set({ desired_state: "running" })
			.where("id", "=", workspace.id)
			.execute();
		const session = await world.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", aliceId)
			.executeTakeFirstOrThrow();
		await world.db
			.insertInto("preview_sessions")
			.values({
				token_hash: "hash-disable",
				user_id: aliceId,
				session_id: session.id,
				workspace_id: workspace.id,
				port: 3000,
				preview_host: "x.preview.localhost",
			})
			.execute();

		const carol = await adminJar();
		const res = await world.app.inject({
			method: "POST",
			url: `/admin/users/${aliceId}/disable`,
			headers: csrfHeaders(carol, PUBLIC_URL),
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().disabledAt).not.toBeNull();

		// The student's next request is refused.
		const next = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspace.id}`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(next.statusCode).toBe(401);

		const sessions = await world.db
			.selectFrom("sessions")
			.select("id")
			.where("user_id", "=", aliceId)
			.execute();
		expect(sessions).toHaveLength(0);
		// No preview session of theirs is left live (the rows die with the sessions).
		const livePreviews = await world.db
			.selectFrom("preview_sessions")
			.select("id")
			.where("user_id", "=", aliceId)
			.where("revoked_at", "is", null)
			.execute();
		expect(livePreviews).toHaveLength(0);
		const row = await world.db
			.selectFrom("workspaces")
			.select("desired_state")
			.where("id", "=", workspace.id)
			.executeTakeFirstOrThrow();
		expect(row.desired_state).toBe("stopped");

		// A new sign-in is denied.
		expect((await loginAs(world.app, "alice", new CookieJar())).status).toBe(403);

		const list = await world.app.inject({
			method: "GET",
			url: "/admin/users",
			headers: { cookie: carol.cookieHeader() },
		});
		const listed = (list.json().users as AdminUser[]).find(
			(user) => user.id === aliceId,
		);
		expect(listed?.markers?.disabled).toBe(true);

		// Enable lets sign-in work again.
		const enabled = await world.app.inject({
			method: "POST",
			url: `/admin/users/${aliceId}/enable`,
			headers: csrfHeaders(carol, PUBLIC_URL),
		});
		expect(enabled.statusCode).toBe(200);
		expect(enabled.json().disabledAt).toBeNull();
		expect((await loginAs(world.app, "alice", new CookieJar())).status).toBe(302);

		const audits = await world.db
			.selectFrom("audit_events")
			.select(["action", "actor", "metadata"])
			.where("target", "=", aliceId)
			.where("action", "in", ["user.disabled", "user.enabled"])
			.orderBy("id")
			.execute();
		const carolId = await userId("Carol");
		expect(audits).toEqual([
			{
				action: "user.disabled",
				actor: `user:${carolId}`,
				metadata: { ip: expect.any(String), userAgent: expect.any(String) },
			},
			{
				action: "user.enabled",
				actor: `user:${carolId}`,
				metadata: { ip: expect.any(String), userAgent: expect.any(String) },
			},
		]);
	},
);

dbTest("an administrator cannot disable their own account", async () => {
	const carol = await adminJar();
	const res = await world.app.inject({
		method: "POST",
		url: `/admin/users/${await userId("Carol")}/disable`,
		headers: csrfHeaders(carol, PUBLIC_URL),
	});
	expect(res.statusCode).toBe(400);
	expect(res.json().code).toBe("VALIDATION_FAILED");
});

dbTest("disable and enable answer 404 and 400 for bad ids", async () => {
	const carol = await adminJar();
	for (const action of ["disable", "enable"]) {
		const missing = await world.app.inject({
			method: "POST",
			url: `/admin/users/${crypto.randomUUID()}/${action}`,
			headers: csrfHeaders(carol, PUBLIC_URL),
		});
		expect(missing.statusCode).toBe(404);
		const bad = await world.app.inject({
			method: "POST",
			url: `/admin/users/not-a-uuid/${action}`,
			headers: csrfHeaders(carol, PUBLIC_URL),
		});
		expect(bad.statusCode).toBe(400);
	}
});

dbTest(
	"two administrators disabling each other at once leave one enabled",
	async () => {
		const carol = await adminJar();
		const alice = await studentJar();
		const carolId = await userId("Carol");
		const aliceId = await userId("Alice");
		await world.db
			.updateTable("users")
			.set({ role: "administrator" })
			.where("id", "=", aliceId)
			.execute();

		// Hold the users rows so both requests queue on the lock before either
		// decides; without the lock both would see the other still enabled.
		let pending: Promise<Awaited<ReturnType<typeof world.app.inject>>[]> | undefined;
		let waited = 0;
		await world.db.transaction().execute(async (trx) => {
			await sql`select 1 from users for update`.execute(trx);
			pending = Promise.all([
				world.app.inject({
					method: "POST",
					url: `/admin/users/${aliceId}/disable`,
					headers: csrfHeaders(carol, PUBLIC_URL),
				}),
				world.app.inject({
					method: "POST",
					url: `/admin/users/${carolId}/disable`,
					headers: csrfHeaders(alice, PUBLIC_URL),
				}),
			]);
			for (let i = 0; i < 200; i++) {
				const waiting = await sql<{ n: number }>`
					select count(*)::int as n from pg_stat_activity
					where wait_event_type = 'Lock' and datname = current_database()`.execute(
					world.db,
				);
				waited = waiting.rows[0]?.n ?? 0;
				if (waited === 2) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		});
		expect(waited).toBe(2);
		const results = await (pending as NonNullable<typeof pending>);
		expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
		const enabledAdmins = await world.db
			.selectFrom("users")
			.select("id")
			.where("role", "=", "administrator")
			.where("disabled_at", "is", null)
			.execute();
		expect(enabledAdmins).toHaveLength(1);
	},
);

dbTest(
	"the user list carries the provider role, the grant and the linked marker",
	async () => {
		const student = new CookieJar();
		await loginAs(world.app, "alice", student);
		const jar = await adminJar();
		const alice = await world.db
			.selectFrom("users")
			.select("id")
			.where("display_name", "=", "Alice Student")
			.executeTakeFirstOrThrow();
		await world.db
			.updateTable("users")
			.set({ granted_role: "administrator", role: "administrator" })
			.where("id", "=", alice.id)
			.execute();
		const course = await insertTestLtiUser(world.db);
		await world.db
			.insertInto("account_links")
			.values({
				course_user_id: course,
				user_id: alice.id,
				platform_issuer: "https://lms.test.invalid",
				archived_at: null,
			})
			.execute();

		const list = await world.app.inject({
			method: "GET",
			url: "/admin/users",
			headers: { cookie: jar.cookieHeader() },
		});
		const users = list.json().users as AdminUser[];
		expect(users.find((u) => u.id === alice.id)).toMatchObject({
			role: "administrator",
			providerRole: "student",
			grantedRole: "administrator",
			markers: { linked: false },
		});
		expect(users.find((u) => u.id === course)).toMatchObject({
			providerRole: "student",
			grantedRole: null,
			markers: { linked: true },
		});
	},
);

// --- Promote and demote ---

function adminPost(jar: CookieJar, url: string) {
	return world.app.inject({
		method: "POST",
		url,
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

async function roleAudits() {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "metadata"])
		.where("action", "=", "user.role_changed")
		.orderBy("id")
		.execute();
}

dbTest("a role grant whose audit row cannot be written does not happen", async () => {
	const carol = await adminJar();
	await studentJar();
	const aliceId = await userId("Alice");
	const restore = await failAuditFor(world.db, "user.role_changed");
	try {
		const res = await adminPost(carol, `/admin/users/${aliceId}/promote`);
		expect(res.statusCode).toBe(500);
	} finally {
		await restore();
	}
	const alice = await world.db
		.selectFrom("users")
		.select(["role", "granted_role"])
		.where("id", "=", aliceId)
		.executeTakeFirstOrThrow();
	expect(alice).toEqual({ role: "student", granted_role: null });
	expect(await roleAudits()).toEqual([]);
});

dbTest("promote grants administrator once, audited with the actor", async () => {
	const carol = await adminJar();
	await studentJar();
	const carolId = await userId("Carol");
	const aliceId = await userId("Alice");

	const res = await adminPost(carol, `/admin/users/${aliceId}/promote`);
	expect(res.statusCode).toBe(200);
	expect(res.json() as AdminUser).toMatchObject({
		id: aliceId,
		role: "administrator",
		providerRole: "student",
		grantedRole: "administrator",
	});
	const again = await adminPost(carol, `/admin/users/${aliceId}/promote`);
	expect(again.statusCode).toBe(200);
	expect(await roleAudits()).toEqual([
		{
			actor: `user:${carolId}`,
			target: aliceId,
			metadata: {
				from: "student",
				to: "administrator",
				source: "admin",
				ip: expect.any(String),
				userAgent: expect.any(String),
			},
		},
	]);
	// The grant survives alice's next sign-in.
	const alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	const me = await world.app.inject({
		url: "/auth/me",
		headers: { cookie: alice.cookieHeader() },
	});
	expect(me.json().role).toBe("administrator");
});

dbTest("promote refuses a course account; bad ids are 404 and 400", async () => {
	const carol = await adminJar();
	const courseId = await insertTestLtiUser(world.db);
	const res = await adminPost(carol, `/admin/users/${courseId}/promote`);
	expect(res.statusCode).toBe(400);
	expect(res.json().message).toBe("Only SSO accounts can be administrators.");
	for (const action of ["promote", "demote"]) {
		const missing = await adminPost(
			carol,
			`/admin/users/${crypto.randomUUID()}/${action}`,
		);
		expect(missing.statusCode).toBe(404);
		const bad = await adminPost(carol, `/admin/users/not-a-uuid/${action}`);
		expect(bad.statusCode).toBe(400);
	}
	expect(await roleAudits()).toEqual([]);
});

dbTest("demote removes a grant and returns the provider role", async () => {
	const carol = await adminJar();
	await studentJar();
	const carolId = await userId("Carol");
	const aliceId = await userId("Alice");
	await adminPost(carol, `/admin/users/${aliceId}/promote`);
	const res = await adminPost(carol, `/admin/users/${aliceId}/demote`);
	expect(res.statusCode).toBe(200);
	expect(res.json()).toMatchObject({ role: "student", grantedRole: null });
	expect((await roleAudits())[1]).toMatchObject({
		actor: `user:${carolId}`,
		target: aliceId,
		metadata: { from: "administrator", to: "student", source: "admin" },
	});
});

/** Make a key for a person who already holds a staff role, and read back whether it is revoked. */
async function keyFor(userId: string) {
	const made = await createApiKey(world.db, userId, {
		name: "Laptop",
		scope: "read",
		periodDays: 30,
	});
	if (!made.ok) throw new Error(made.reason);
	return {
		id: made.key.id,
		revoked: async () =>
			(
				await world.db
					.selectFrom("api_keys")
					.select("revoked_at")
					.where("id", "=", made.key.id)
					.executeTakeFirstOrThrow()
			).revoked_at !== null,
	};
}

async function keyAudits() {
	return world.db
		.selectFrom("audit_events")
		.select(["actor", "target", "metadata"])
		.where("action", "=", "api_key.revoked")
		.orderBy("id")
		.execute();
}

dbTest(
	"a role change that leaves a person a student revokes their API keys, audited",
	async () => {
		const carol = await adminJar();
		await studentJar();
		const carolId = await userId("Carol");
		const aliceId = await userId("Alice");

		await adminPost(carol, `/admin/users/${aliceId}/promote`);
		const demoted = await keyFor(aliceId);
		expect((await adminPost(carol, `/admin/users/${aliceId}/demote`)).statusCode).toBe(
			200,
		);
		expect(await demoted.revoked()).toBe(true);

		await adminPost(carol, `/admin/users/${aliceId}/make-instructor`);
		const removed = await keyFor(aliceId);
		expect(
			(await adminPost(carol, `/admin/users/${aliceId}/remove-instructor`)).statusCode,
		).toBe(200);
		expect(await removed.revoked()).toBe(true);

		// Promoting the person again does not bring either key back.
		await adminPost(carol, `/admin/users/${aliceId}/promote`);
		expect(await demoted.revoked()).toBe(true);
		expect(await keyAudits()).toEqual([
			{
				actor: `user:${carolId}`,
				target: aliceId,
				metadata: expect.objectContaining({
					keyId: demoted.id,
					reason: "role_removed",
				}),
			},
			{
				actor: `user:${carolId}`,
				target: aliceId,
				metadata: expect.objectContaining({
					keyId: removed.id,
					reason: "role_removed",
				}),
			},
		]);
	},
);

dbTest("a demotion that leaves the person an instructor keeps their keys", async () => {
	const carol = await adminJar();
	await studentJar();
	const aliceId = await userId("Alice");
	await adminPost(carol, `/admin/users/${aliceId}/promote`);
	await world.db
		.updateTable("users")
		.set({ provider_role: "instructor" })
		.where("id", "=", aliceId)
		.execute();
	const key = await keyFor(aliceId);
	const res = await adminPost(carol, `/admin/users/${aliceId}/demote`);
	expect(res.json()).toMatchObject({ role: "instructor" });
	expect(await key.revoked()).toBe(false);
	expect(await keyAudits()).toEqual([]);
});

dbTest(
	"demote refuses oneself, a provider administrator, and a non-administrator",
	async () => {
		const carol = await adminJar();
		await studentJar();
		const carolId = await userId("Carol");
		const aliceId = await userId("Alice");

		const self = await adminPost(carol, `/admin/users/${carolId}/demote`);
		expect(self.statusCode).toBe(400);
		expect(self.json().message).toBe("You cannot demote your own account.");

		const student = await adminPost(carol, `/admin/users/${aliceId}/demote`);
		expect(student.statusCode).toBe(400);
		expect(student.json().message).toBe("This account is not an administrator.");

		await adminPost(carol, `/admin/users/${aliceId}/promote`);
		const alice = new CookieJar();
		await loginAs(world.app, "alice", alice);
		const provider = await adminPost(alice, `/admin/users/${carolId}/demote`);
		expect(provider.statusCode).toBe(400);
		expect(provider.json().message).toBe(
			"This administrator comes from the SSO provider's groups.",
		);
	},
);

dbTest(
	"demoting a provider administrator who also holds a grant changes no role and writes no audit",
	async () => {
		const carol = await adminJar();
		await studentJar();
		const carolId = await userId("Carol");
		const aliceId = await userId("Alice");
		await adminPost(carol, `/admin/users/${aliceId}/promote`);
		await world.db
			.updateTable("users")
			.set({ granted_role: "administrator" })
			.where("id", "=", carolId)
			.execute();
		const alice = new CookieJar();
		await loginAs(world.app, "alice", alice);
		const res = await adminPost(alice, `/admin/users/${carolId}/demote`);
		expect(res.statusCode).toBe(200);
		expect(res.json()).toMatchObject({ role: "administrator", grantedRole: null });
		// Only alice's promotion is on record.
		expect(await roleAudits()).toHaveLength(1);
	},
);

dbTest(
	"two granted administrators demoting each other at once leave one administrator",
	async () => {
		await adminJar();
		await studentJar();
		await loginAs(world.app, "bob", new CookieJar());
		const aliceId = await userId("Alice");
		const bobId = await userId("Bob");
		await world.db
			.updateTable("users")
			.set({ granted_role: "administrator", role: "administrator" })
			.where("id", "in", [aliceId, bobId])
			.execute();
		// Only the two granted administrators remain.
		await world.db
			.updateTable("users")
			.set({ role: "student", provider_role: "student" })
			.where("display_name", "like", "Carol%")
			.execute();
		const alice = new CookieJar();
		await loginAs(world.app, "alice", alice);
		const bob = new CookieJar();
		await loginAs(world.app, "bob", bob);

		let pending: Promise<Awaited<ReturnType<typeof world.app.inject>>[]> | undefined;
		let waited = 0;
		await world.db.transaction().execute(async (trx) => {
			await sql`select 1 from users for update`.execute(trx);
			pending = Promise.all([
				adminPost(alice, `/admin/users/${bobId}/demote`),
				adminPost(bob, `/admin/users/${aliceId}/demote`),
			]);
			for (let i = 0; i < 200; i++) {
				const waiting = await sql<{ n: number }>`
					select count(*)::int as n from pg_stat_activity
					where wait_event_type = 'Lock' and datname = current_database()`.execute(
					world.db,
				);
				waited = waiting.rows[0]?.n ?? 0;
				if (waited === 2) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		});
		expect(waited).toBe(2);
		const results = await (pending as NonNullable<typeof pending>);
		expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
		const refused = results.find((r) => r.statusCode === 400);
		expect(refused?.json().message).toBe(
			"At least one other enabled administrator must remain.",
		);
		const admins = await world.db
			.selectFrom("users")
			.select("id")
			.where("role", "=", "administrator")
			.execute();
		expect(admins).toHaveLength(1);
	},
);

// --- Make and remove instructor ---

dbTest(
	"make instructor grants instructor once, audited, and survives the next sign-in",
	async () => {
		const carol = await adminJar();
		await studentJar();
		const carolId = await userId("Carol");
		const aliceId = await userId("Alice");

		const res = await adminPost(carol, `/admin/users/${aliceId}/make-instructor`);
		expect(res.statusCode).toBe(200);
		expect(res.json() as AdminUser).toMatchObject({
			id: aliceId,
			role: "instructor",
			providerRole: "student",
			grantedRole: "instructor",
		});
		const again = await adminPost(carol, `/admin/users/${aliceId}/make-instructor`);
		expect(again.statusCode).toBe(200);
		expect(await roleAudits()).toEqual([
			{
				actor: `user:${carolId}`,
				target: aliceId,
				metadata: {
					from: "student",
					to: "instructor",
					source: "admin",
					ip: expect.any(String),
					userAgent: expect.any(String),
				},
			},
		]);
		// The grant survives alice's next sign-in.
		const alice = new CookieJar();
		await loginAs(world.app, "alice", alice);
		const me = await world.app.inject({
			url: "/auth/me",
			headers: { cookie: alice.cookieHeader() },
		});
		expect(me.json().role).toBe("instructor");
	},
);

dbTest("make instructor keeps the account's sessions", async () => {
	const carol = await adminJar();
	const alice = await studentJar();
	const aliceId = await userId("Alice");
	await adminPost(carol, `/admin/users/${aliceId}/make-instructor`);
	const me = await world.app.inject({
		url: "/auth/me",
		headers: { cookie: alice.cookieHeader() },
	});
	expect(me.statusCode).toBe(200);
	expect(me.json().role).toBe("instructor");
});

dbTest(
	"make instructor leaves a provider administrator alone and refuses a granted one",
	async () => {
		const carol = await adminJar();
		await studentJar();
		const carolId = await userId("Carol");
		const aliceId = await userId("Alice");

		const provider = await adminPost(carol, `/admin/users/${carolId}/make-instructor`);
		expect(provider.statusCode).toBe(200);
		expect(provider.json()).toMatchObject({ role: "administrator", grantedRole: null });

		await adminPost(carol, `/admin/users/${aliceId}/promote`);
		const granted = await adminPost(carol, `/admin/users/${aliceId}/make-instructor`);
		expect(granted.statusCode).toBe(400);
		expect(granted.json().message).toBe("Demote first.");
		const remove = await adminPost(carol, `/admin/users/${aliceId}/remove-instructor`);
		expect(remove.statusCode).toBe(400);
		// Only the promotion is on record; the administrator grant is untouched.
		expect(await roleAudits()).toHaveLength(1);
		const row = await world.db
			.selectFrom("users")
			.select(["role", "granted_role"])
			.where("id", "=", aliceId)
			.executeTakeFirstOrThrow();
		expect(row).toEqual({ role: "administrator", granted_role: "administrator" });
	},
);

dbTest(
	"make and remove instructor refuse a course account; bad ids are 404 and 400",
	async () => {
		const carol = await adminJar();
		const courseId = await insertTestLtiUser(world.db);
		const make = await adminPost(carol, `/admin/users/${courseId}/make-instructor`);
		expect(make.statusCode).toBe(400);
		expect(make.json().message).toBe("Only SSO accounts can be instructors.");
		const remove = await adminPost(carol, `/admin/users/${courseId}/remove-instructor`);
		expect(remove.statusCode).toBe(400);
		for (const action of ["make-instructor", "remove-instructor"]) {
			const missing = await adminPost(
				carol,
				`/admin/users/${crypto.randomUUID()}/${action}`,
			);
			expect(missing.statusCode).toBe(404);
			const bad = await adminPost(carol, `/admin/users/not-a-uuid/${action}`);
			expect(bad.statusCode).toBe(400);
		}
		expect(await roleAudits()).toEqual([]);
	},
);

dbTest("remove instructor clears the grant and returns the provider role", async () => {
	const carol = await adminJar();
	await studentJar();
	const carolId = await userId("Carol");
	const aliceId = await userId("Alice");
	await adminPost(carol, `/admin/users/${aliceId}/make-instructor`);
	const res = await adminPost(carol, `/admin/users/${aliceId}/remove-instructor`);
	expect(res.statusCode).toBe(200);
	expect(res.json()).toMatchObject({ role: "student", grantedRole: null });
	expect((await roleAudits())[1]).toMatchObject({
		actor: `user:${carolId}`,
		target: aliceId,
		metadata: { from: "instructor", to: "student", source: "admin" },
	});
	const none = await adminPost(carol, `/admin/users/${aliceId}/remove-instructor`);
	expect(none.statusCode).toBe(400);
	expect(none.json().message).toBe("This account has no instructor grant.");
});

dbTest("a student cannot make anyone an instructor", async () => {
	const alice = await studentJar();
	const aliceId = await userId("Alice");
	const res = await adminPost(alice, `/admin/users/${aliceId}/make-instructor`);
	expect(res.statusCode).toBe(403);
});

// --- Resource guard and acceptable-use settings (SPEC.md §24.11) ---

dbTest("the guard settings are saved, audited together, and read back", async () => {
	await seedSettings();
	const jar = await adminJar();

	const put = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: {
			cpuGuardThresholdPercent: 70,
			memoryGuardThresholdPercent: 95,
			guardWindowMinutes: 15,
			cpuThrottleSharePercent: 50,
			idleStopMinutes: 0,
		},
	});
	expect(put.statusCode).toBe(200);
	expect(put.json()).toMatchObject({
		cpuGuardThresholdPercent: 70,
		memoryGuardThresholdPercent: 95,
		guardWindowMinutes: 15,
		cpuThrottleSharePercent: 50,
		idleStopMinutes: 0,
		shutdownGraceSeconds: 600,
	});

	const after = await world.app.inject({
		method: "GET",
		url: "/admin/settings",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(after.json()).toMatchObject({
		cpuGuardThresholdPercent: 70,
		idleStopMinutes: 0,
	});

	const guard = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "settings.resource_guard_updated")
		.execute();
	expect(guard).toHaveLength(1);
	expect(guard[0]?.metadata).toMatchObject({
		from: {
			cpuGuardThresholdPercent: 80,
			memoryGuardThresholdPercent: 90,
			guardWindowMinutes: 30,
			cpuThrottleSharePercent: 25,
		},
		to: {
			cpuGuardThresholdPercent: 70,
			memoryGuardThresholdPercent: 95,
			guardWindowMinutes: 15,
			cpuThrottleSharePercent: 50,
		},
	});
	const idle = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "settings.idle_stop_updated")
		.execute();
	expect(idle).toHaveLength(1);
	expect(idle[0]?.metadata).toMatchObject({ from: 60, to: 0 });
});

dbTest(
	"the idle-lift settings default to 5 minutes under 10%, save, and are audited with the guard",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json()).toMatchObject({
			cpuIdleLiftMinutes: 5,
			cpuIdleLiftPercent: 10,
		});

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { cpuIdleLiftMinutes: 12, cpuIdleLiftPercent: 0 },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json()).toMatchObject({ cpuIdleLiftMinutes: 12, cpuIdleLiftPercent: 0 });
		const after = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(after.json()).toMatchObject({
			cpuIdleLiftMinutes: 12,
			cpuIdleLiftPercent: 0,
		});

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.resource_guard_updated"]);
		expect(rows[0]?.metadata).toMatchObject({
			from: { cpuIdleLiftMinutes: 5, cpuIdleLiftPercent: 10 },
			to: { cpuIdleLiftMinutes: 12, cpuIdleLiftPercent: 0 },
		});
	},
);

dbTest(
	"the throttle-hold settings default to 3 in 24 hours, save, and are audited with the guard",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json()).toMatchObject({
			cpuThrottleHoldAfter: 3,
			cpuThrottleHoldHours: 24,
		});

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { cpuThrottleHoldAfter: 0, cpuThrottleHoldHours: 168 },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json()).toMatchObject({
			cpuThrottleHoldAfter: 0,
			cpuThrottleHoldHours: 168,
		});

		for (const payload of [
			{ cpuThrottleHoldAfter: 11 },
			{ cpuThrottleHoldAfter: -1 },
			{ cpuThrottleHoldHours: 0 },
			{ cpuThrottleHoldHours: 169 },
		]) {
			const res = await world.app.inject({
				method: "PUT",
				url: "/admin/settings",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload,
			});
			expect(res.statusCode, JSON.stringify(payload)).toBe(400);
		}

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.resource_guard_updated"]);
		expect(rows[0]?.metadata).toMatchObject({
			from: { cpuThrottleHoldAfter: 3, cpuThrottleHoldHours: 24 },
			to: { cpuThrottleHoldAfter: 0, cpuThrottleHoldHours: 168 },
		});
	},
);

dbTest("the guard audit row names only the fields that were sent", async () => {
	await seedSettings();
	const jar = await adminJar();
	const put = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { guardWindowMinutes: 45 },
	});
	expect(put.statusCode).toBe(200);
	expect(put.json().cpuGuardThresholdPercent).toBe(80);
	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("target", "=", "settings")
		.execute();
	expect(rows.map((row) => row.action)).toEqual(["settings.resource_guard_updated"]);
	const metadata = rows[0]?.metadata as { from: object; to: object };
	expect(metadata.from).toEqual({ guardWindowMinutes: 30 });
	expect(metadata.to).toEqual({ guardWindowMinutes: 45 });
});

dbTest(
	"a save that changes nothing writes no guard or idle stop audit row",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: {
				cpuGuardThresholdPercent: 80,
				memoryGuardThresholdPercent: 90,
				guardWindowMinutes: 45,
				cpuThrottleSharePercent: 25,
				idleStopMinutes: 60,
			},
		});
		expect(put.statusCode).toBe(200);
		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.resource_guard_updated"]);
		const metadata = rows[0]?.metadata as { from: object; to: object };
		expect(metadata.from).toEqual({ guardWindowMinutes: 30 });
		expect(metadata.to).toEqual({ guardWindowMinutes: 45 });

		const again = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: {
				cpuGuardThresholdPercent: 80,
				memoryGuardThresholdPercent: 90,
				guardWindowMinutes: 45,
				cpuThrottleSharePercent: 25,
				idleStopMinutes: 60,
			},
		});
		expect(again.statusCode).toBe(200);
		const after = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(after).toHaveLength(1);
	},
);

dbTest("the guard settings accept their edges and refuse outside them", async () => {
	await seedSettings();
	const jar = await adminJar();
	const good = [
		{ cpuGuardThresholdPercent: 1 },
		{ cpuGuardThresholdPercent: 100 },
		{ memoryGuardThresholdPercent: 1 },
		{ memoryGuardThresholdPercent: 100 },
		{ guardWindowMinutes: 5 },
		{ guardWindowMinutes: 240 },
		{ cpuThrottleSharePercent: 5 },
		{ cpuThrottleSharePercent: 100 },
		{ cpuIdleLiftMinutes: 1 },
		{ cpuIdleLiftMinutes: 60 },
		{ cpuIdleLiftPercent: 0 },
		{ cpuIdleLiftPercent: 100 },
		{ idleStopMinutes: 0 },
		{ idleStopMinutes: 10 },
		{ idleStopMinutes: 1440 },
	];
	for (const payload of good) {
		const res = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload,
		});
		expect(res.statusCode, JSON.stringify(payload)).toBe(200);
	}
	const bad = [
		{ cpuGuardThresholdPercent: 0 },
		{ cpuGuardThresholdPercent: 101 },
		{ memoryGuardThresholdPercent: 0 },
		{ memoryGuardThresholdPercent: 101 },
		{ guardWindowMinutes: 4 },
		{ guardWindowMinutes: 241 },
		{ cpuThrottleSharePercent: 4 },
		{ cpuThrottleSharePercent: 101 },
		{ cpuIdleLiftMinutes: 0 },
		{ cpuIdleLiftMinutes: 61 },
		{ cpuIdleLiftPercent: -1 },
		{ cpuIdleLiftPercent: 101 },
		{ idleStopMinutes: 9 },
		{ idleStopMinutes: 1441 },
		{ idleStopMinutes: -1 },
		{ guardWindowMinutes: 30.5 },
		{ acceptableUseVersion: 5 },
		{ acceptableUseText: "   " },
		{ acceptableUseText: "x".repeat(10_001) },
	];
	for (const payload of bad) {
		const res = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload,
		});
		expect(res.statusCode, JSON.stringify(payload)).toBe(400);
		expect(res.json().code).toBe("VALIDATION_FAILED");
	}
});

dbTest("a changed statement bumps the version and audits versions only", async () => {
	await seedSettings();
	const jar = await adminJar();
	const save = (acceptableUseText: string | null) =>
		world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { acceptableUseText },
		});
	// The administrator who saved a new text accepts it too (SPEC.md section 5.1).
	const accept = async (version: number) => {
		const res = await world.app.inject({
			method: "POST",
			url: "/me/acceptable-use",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { version },
		});
		// Passing the gate gives the session a new ID (SPEC.md section 5.3).
		jar.capture(res);
		return res;
	};

	const first = await save("Be kind to the servers.");
	expect(first.statusCode).toBe(200);
	expect(first.json()).toMatchObject({
		acceptableUseText: "Be kind to the servers.",
		acceptableUseVersion: 2,
	});
	expect((await accept(2)).statusCode).toBe(204);

	// Saving the same text again asks nobody to accept again.
	const same = await save("Be kind to the servers.");
	expect(same.json().acceptableUseVersion).toBe(2);

	// Resetting to the default from a custom text is a change.
	const reset = await save(null);
	expect(reset.json()).toMatchObject({
		acceptableUseText: null,
		acceptableUseVersion: 3,
	});

	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "settings.acceptable_use_updated")
		.orderBy("id")
		.execute();
	expect(rows.map((row) => row.metadata)).toMatchObject([
		{ fromVersion: 1, toVersion: 2 },
		{ fromVersion: 2, toVersion: 3 },
	]);
	expect(JSON.stringify(rows)).not.toContain("Be kind");
});

dbTest(
	"two statements saved at once each bump the version, so neither is accepted unseen",
	async () => {
		await seedSettings();
		// The first save's read of the settings row is held until the second save has committed.
		let held = false;
		let release = () => {};
		const secondDone = new Promise<void>((resolve) => {
			release = resolve;
		});
		const holdFirstRead: KyselyPlugin = {
			transformQuery: (args) => args.node,
			transformResult: async (args) => {
				const row = args.result.rows[0] as
					| { acceptable_use_version?: unknown }
					| undefined;
				if (!held && row?.acceptable_use_version !== undefined) {
					held = true;
					await secondDone;
				}
				return args.result;
			},
		};
		const heldApp = buildTestServer(
			world.db.withPlugin(holdFirstRead),
			world.mock.issuer,
		);
		await heldApp.ready();
		try {
			const jar = new CookieJar();
			await loginAs(world.app, "carol", jar);
			const save = (app: typeof world.app, acceptableUseText: string) =>
				app.inject({
					method: "PUT",
					url: "/admin/settings",
					headers: csrfHeaders(jar, PUBLIC_URL),
					payload: { acceptableUseText },
				});
			const first = save(heldApp, "First text.");
			await expect.poll(() => held).toBe(true);
			expect((await save(world.app, "Second text.")).statusCode).toBe(200);
			release();
			expect((await first).statusCode).toBe(200);
		} finally {
			release();
			await heldApp.close();
		}

		const row = await world.db
			.selectFrom("settings")
			.select(["acceptable_use_text", "acceptable_use_version"])
			.executeTakeFirstOrThrow();
		expect(row).toEqual({
			acceptable_use_text: "First text.",
			acceptable_use_version: 3,
		});
	},
);

dbTest(
	"the keep-running cap defaults to 12 hours, saves 0 to 168, and is audited",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json().keepRunningMaxHours).toBe(12);

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { keepRunningMaxHours: 0 },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json().keepRunningMaxHours).toBe(0);

		for (const payload of [{ keepRunningMaxHours: -1 }, { keepRunningMaxHours: 169 }]) {
			const res = await world.app.inject({
				method: "PUT",
				url: "/admin/settings",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload,
			});
			expect(res.statusCode, JSON.stringify(payload)).toBe(400);
		}

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.keep_running_updated"]);
		expect(rows[0]?.metadata).toMatchObject({ from: 12, to: 0 });
	},
);

dbTest(
	"voice input is on by default, an administrator turns it off with an audit row, and students see the switch",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const student = await studentJar();
		const studentSettings = async () =>
			(
				await world.app.inject({
					method: "GET",
					url: "/me/settings",
					headers: { cookie: student.cookieHeader() },
				})
			).json().voiceInputEnabled;
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json().voiceInputEnabled).toBe(true);
		expect(await studentSettings()).toBe(true);

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { voiceInputEnabled: false },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json().voiceInputEnabled).toBe(false);
		expect(await studentSettings()).toBe(false);

		const refused = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(student, PUBLIC_URL),
			payload: { voiceInputEnabled: true },
		});
		expect(refused.statusCode).toBe(403);

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.voice_input_updated"]);
		expect(rows[0]?.metadata).toMatchObject({ from: true, to: false });
	},
);

dbTest(
	"the nightly coding-agents update is off by default and only an administrator turns it on, with an audit row",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const student = await studentJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json().codingAgentsAutoUpdate).toBe(false);

		const refused = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(student, PUBLIC_URL),
			payload: { codingAgentsAutoUpdate: true },
		});
		expect(refused.statusCode).toBe(403);
		const notBoolean = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { codingAgentsAutoUpdate: "yes" },
		});
		expect(notBoolean.statusCode).toBe(400);

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { codingAgentsAutoUpdate: true },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json().codingAgentsAutoUpdate).toBe(true);
		const stored = await world.db
			.selectFrom("settings")
			.select("coding_agents_auto_update")
			.executeTakeFirstOrThrow();
		expect(stored.coding_agents_auto_update).toBe(true);

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual([
			"settings.coding_agents_auto_update_updated",
		]);
		expect(rows[0]?.metadata).toMatchObject({ from: false, to: true });
	},
);

const CODE_HELP_BOTH = ["python", "typescript"];

dbTest(
	"code help is on for both languages by default and an administrator changes the set with an audit row",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const student = await studentJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json().codeHelpLanguages).toEqual(CODE_HELP_BOTH);

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { codeHelpLanguages: ["python"] },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json().codeHelpLanguages).toEqual(["python"]);

		const refused = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(student, PUBLIC_URL),
			payload: { codeHelpLanguages: CODE_HELP_BOTH },
		});
		expect(refused.statusCode).toBe(403);

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.code_help_updated"]);
		expect(rows[0]?.metadata).toMatchObject({ from: CODE_HELP_BOTH, to: ["python"] });
	},
);

dbTest(
	"an empty set turns code help off, and the set is stored in canonical order",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const put = (codeHelpLanguages: string[]) =>
			world.app.inject({
				method: "PUT",
				url: "/admin/settings",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { codeHelpLanguages },
			});
		const off = await put([]);
		expect(off.statusCode).toBe(200);
		expect(off.json().codeHelpLanguages).toEqual([]);

		const back = await put(["typescript", "python"]);
		expect(back.json().codeHelpLanguages).toEqual(CODE_HELP_BOTH);
		const stored = await world.db
			.selectFrom("settings")
			.select("code_help_languages")
			.executeTakeFirstOrThrow();
		expect(stored.code_help_languages).toEqual(CODE_HELP_BOTH);

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "settings.code_help_updated")
			.orderBy("id")
			.execute();
		expect(rows.map((row) => row.metadata)).toMatchObject([
			{ from: CODE_HELP_BOTH, to: [] },
			{ from: [], to: CODE_HELP_BOTH },
		]);
	},
);

dbTest("saving the same set, in any order, writes no audit row", async () => {
	await seedSettings();
	const jar = await adminJar();
	const put = await world.app.inject({
		method: "PUT",
		url: "/admin/settings",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { codeHelpLanguages: ["typescript", "python"] },
	});
	expect(put.statusCode).toBe(200);
	expect(put.json().codeHelpLanguages).toEqual(CODE_HELP_BOTH);
	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "settings.code_help_updated")
		.execute();
	expect(rows).toEqual([]);
});

dbTest(
	"the code-help languages are refused with 400 when an id has not shipped, repeats or is not an array",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		for (const codeHelpLanguages of [
			["java"],
			["python", "python"],
			"python",
			true,
			null,
		]) {
			const res = await world.app.inject({
				method: "PUT",
				url: "/admin/settings",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { codeHelpLanguages },
			});
			expect(res.statusCode, JSON.stringify(codeHelpLanguages)).toBe(400);
		}
		const stored = await world.db
			.selectFrom("settings")
			.select("code_help_languages")
			.executeTakeFirstOrThrow();
		expect(stored.code_help_languages).toEqual(CODE_HELP_BOTH);
	},
);

dbTest("reading drops an id the build does not ship", async () => {
	await seedSettings();
	await world.db
		.updateTable("settings")
		.set({ code_help_languages: ["java", "typescript"] })
		.execute();
	const jar = await adminJar();
	const res = await world.app.inject({
		method: "GET",
		url: "/admin/settings",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(res.json().codeHelpLanguages).toEqual(["typescript"]);
});

dbTest(
	"account email is off by default and an administrator turns it on with an audit row",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json().accountEmailEnabled).toBe(false);

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { accountEmailEnabled: true },
		});
		expect(put.statusCode).toBe(200);
		expect(put.json().accountEmailEnabled).toBe(true);

		const rows = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("target", "=", "settings")
			.execute();
		expect(rows.map((row) => row.action)).toEqual(["settings.account_email_updated"]);
		expect(rows[0]?.metadata).toMatchObject({ from: false, to: true });
	},
);

dbTest(
	"GET /admin/users pages and filters on the server, with markers over every account",
	async () => {
		const carol = await adminJar();
		await world.db
			.insertInto("users")
			.values([
				{
					oidc_issuer: "https://old.example",
					oidc_subject: "bob-old",
					email: "bob@example.edu",
					display_name: "Zed Bob Old",
					role: "student",
					last_login_at: new Date(Date.now() - 5 * 86_400_000).toISOString(),
				},
				{
					oidc_issuer: "https://new.example",
					oidc_subject: "bob-new",
					email: "bob@example.edu",
					display_name: "Bob New",
					role: "student",
					last_login_at: new Date().toISOString(),
				},
			])
			.execute();
		const get = (query: string) =>
			world.app.inject({
				method: "GET",
				url: `/admin/users${query}`,
				headers: { cookie: carol.cookieHeader() },
			});

		const whole = await get("");
		expect(whole.json().total).toBe(3);
		expect(whole.json().users).toHaveLength(3);

		// Only the search match comes back, yet its twin still marks it.
		const searched = await get("?q=zed");
		expect(searched.json().total).toBe(1);
		const [zed] = searched.json().users as AdminUser[];
		expect(zed?.markers.duplicateEmail).toBe(true);
		expect(zed?.markers.stale).toBe(true);

		const page = await get("?limit=2&offset=2&sort=account&dir=ascending");
		expect(page.json().total).toBe(3);
		expect((page.json().users as AdminUser[]).map((u) => u.displayName)).toEqual([
			"Carol Admin",
		]);

		expect((await get("?limit=0")).statusCode).toBe(400);
		expect((await get("?role=teacher")).statusCode).toBe(400);
	},
);

// --- Student data retention (SPEC.md section 25.10) ---

dbTest(
	"the retention period reads 24 months by default, changes with an audit row and refuses a value out of range",
	async () => {
		await seedSettings();
		const jar = await adminJar();
		const before = await world.app.inject({
			method: "GET",
			url: "/admin/settings",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(before.json()).toMatchObject({
			studentRetentionMonths: 24,
			retentionUnwarnedCount: 0,
		});

		const put = await world.app.inject({
			method: "PUT",
			url: "/admin/settings",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { studentRetentionMonths: 5 },
		});
		expect(put.statusCode, put.body).toBe(200);
		expect(put.json().studentRetentionMonths).toBe(5);
		const rows = await world.db
			.selectFrom("audit_events")
			.select(["action", "metadata"])
			.where("target", "=", "settings")
			.execute();
		expect(rows).toEqual([
			{
				action: "settings.student_retention_updated",
				metadata: expect.objectContaining({ from: 24, to: 5 }),
			},
		]);

		for (const months of [0, 121, 2.5]) {
			const bad = await world.app.inject({
				method: "PUT",
				url: "/admin/settings",
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { studentRetentionMonths: months },
			});
			expect(bad.statusCode, String(months)).toBe(400);
		}
	},
);

/** A student whose only course closed `daysAgo` days ago. */
async function closedCourseStudent(daysAgo: number): Promise<string> {
	const id = await insertTestLtiUser(world.db);
	const course = await insertTestLtiMembership(world.db, id, {
		contextId: `retention-${id}`,
	});
	await sql`update lti_contexts set closed_at = now() - make_interval(days => ${daysAgo})
		where id = ${course}`.execute(world.db);
	return id;
}

dbTest("the settings count due students who have no warning yet", async () => {
	await seedSettings();
	const due = await closedCourseStudent(800);
	await closedCourseStudent(800);
	await closedCourseStudent(10);
	const warned = await closedCourseStudent(800);
	await sql`update users set retention_warned_at = now() where id = ${warned}`.execute(
		world.db,
	);
	const jar = await adminJar();
	const read = async () =>
		(
			await world.app.inject({
				method: "GET",
				url: "/admin/settings",
				headers: { cookie: jar.cookieHeader() },
			})
		).json().retentionUnwarnedCount;
	expect(await read()).toBe(2);

	const held = await world.app.inject({
		method: "PUT",
		url: `/admin/users/${due}/retention-hold`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: { hold: true },
	});
	expect(held.statusCode, held.body).toBe(200);
	expect(await read()).toBe(1);
});

dbTest(
	"a retention hold is set and cleared with audit rows, and setting it drops the warning",
	async () => {
		await seedSettings();
		const id = await closedCourseStudent(800);
		await sql`update users set retention_warned_at = now() where id = ${id}`.execute(
			world.db,
		);
		const jar = await adminJar();
		const hold = (value: boolean) =>
			world.app.inject({
				method: "PUT",
				url: `/admin/users/${id}/retention-hold`,
				headers: csrfHeaders(jar, PUBLIC_URL),
				payload: { hold: value },
			});

		const set = await hold(true);
		expect(set.statusCode, set.body).toBe(200);
		expect((set.json() as AdminUser).retentionHold).toBe(true);
		const again = await hold(true);
		expect(again.statusCode).toBe(200);
		const row = await world.db
			.selectFrom("users")
			.select(["retention_hold", "retention_warned_at"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(row).toEqual({ retention_hold: true, retention_warned_at: null });

		const cleared = await hold(false);
		expect((cleared.json() as AdminUser).retentionHold).toBe(false);

		const audits = await world.db
			.selectFrom("audit_events")
			.select(["action", "target", "metadata"])
			.where("action", "=", "user.retention_hold_updated")
			.orderBy("id")
			.execute();
		// Setting an unchanged hold writes nothing.
		expect(audits).toEqual([
			{
				action: "user.retention_hold_updated",
				target: id,
				metadata: expect.objectContaining({ from: false, to: true }),
			},
			{
				action: "user.retention_hold_updated",
				target: id,
				metadata: expect.objectContaining({ from: true, to: false }),
			},
		]);
	},
);

dbTest(
	"the retention hold route refuses a bad body, an unknown user and a student",
	async () => {
		const jar = await adminJar();
		const missing = await world.app.inject({
			method: "PUT",
			url: "/admin/users/00000000-0000-4000-8000-000000000000/retention-hold",
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { hold: true },
		});
		expect(missing.statusCode).toBe(404);
		const id = await closedCourseStudent(800);
		const bad = await world.app.inject({
			method: "PUT",
			url: `/admin/users/${id}/retention-hold`,
			headers: csrfHeaders(jar, PUBLIC_URL),
			payload: { hold: "yes" },
		});
		expect(bad.statusCode).toBe(400);
		const student = await studentJar();
		const refused = await world.app.inject({
			method: "PUT",
			url: `/admin/users/${id}/retention-hold`,
			headers: csrfHeaders(student, PUBLIC_URL),
			payload: { hold: true },
		});
		expect(refused.statusCode).toBe(403);
	},
);
