import {
	createApiKey,
	createOidcClient,
	DEX_ACCOUNT_ISSUER,
	ELEVATED_SESSION_MAX_SECONDS,
} from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { ApiConfig } from "@portikus/config";
import { dbTest } from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import { collectingLogger } from "@portikus/observability/testing";
import { expect } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import {
	buildTestServer,
	PUBLIC_URL,
	testConfig,
	useApiWorld,
} from "../testing/test-support.js";

const world = useApiWorld();

dbTest("GET /auth/me without a session is 401", async () => {
	const res = await world.app.inject({ method: "GET", url: "/auth/me" });
	expect(res.statusCode).toBe(401);
	expect(res.json().code).toBe("UNAUTHORIZED");
});

dbTest("a student can sign in and see themselves", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	const me = await world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(200);
	expect(me.json().role).toBe("student");
	expect(me.json().displayName).toBeTruthy();
	expect(me.json().signInName).toBe("alice");
});

dbTest("after an address move Dex signs into the same account", async () => {
	// The site moves: Dex is served from a new URL (SPEC.md section 5.1).
	const moved = await startMockOidcProvider({
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
	const movedApp = buildTestServer(world.db, moved.issuer);
	try {
		await movedApp.ready();
		expect(moved.issuer).not.toBe(world.mock.issuer);
		expect((await loginAs(world.app, "alice", new CookieJar())).location).toBe("/");
		const before = await world.db.selectFrom("users").select("id").execute();
		expect((await loginAs(movedApp, "alice", new CookieJar())).location).toBe("/");
		const after = await world.db
			.selectFrom("users")
			.select(["id", "oidc_issuer", "oidc_subject"])
			.execute();
		expect(after).toEqual([
			{ id: before[0]?.id, oidc_issuer: DEX_ACCOUNT_ISSUER, oidc_subject: "alice" },
		]);
	} finally {
		await movedApp.close();
		await moved.close();
	}
});

dbTest(
	"the sign-in name is the username, or the subject when there is none",
	async () => {
		const jar = new CookieJar();
		await loginAs(world.app, "alice", jar);
		const me = () =>
			world.app.inject({
				method: "GET",
				url: "/auth/me",
				headers: { cookie: jar.cookieHeader() },
			});

		// A Dex subject is an opaque blob, so the username is what a student recognises.
		await world.db
			.updateTable("users")
			.set({ oidc_subject: "CiQwOGE4Njg0Yi1kYjg4", preferred_username: "alice7" })
			.execute();
		expect((await me()).json().signInName).toBe("alice7");

		await world.db.updateTable("users").set({ preferred_username: "" }).execute();
		expect((await me()).json().signInName).toBe("CiQwOGE4Njg0Yi1kYjg4");

		await world.db.updateTable("users").set({ preferred_username: null }).execute();
		expect((await me()).json().signInName).toBe("CiQwOGE4Njg0Yi1kYjg4");
	},
);

dbTest("the admin group maps to the administrator role", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "carol", jar);

	const me = await world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.json().role).toBe("administrator");
});

dbTest("a user in neither group is refused with 403", async () => {
	const jar = new CookieJar();
	const result = await loginAs(world.app, "dave", jar);
	expect(result.status).toBe(403);
	expect(jar.get("portikus_session")).toBeUndefined();

	const users = await world.db.selectFrom("users").selectAll().execute();
	expect(users).toHaveLength(0);

	const denied = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "auth.login")
		.where("result", "=", "denied")
		.execute();
	expect(denied).toHaveLength(1);
});

dbTest("a role change at sign-in is audited as user.role_changed", async () => {
	const alice = world.mock.users.alice;
	if (!alice) throw new Error("mock user alice is missing");
	const groups = alice.groups;
	await loginAs(world.app, "alice", new CookieJar());
	try {
		alice.groups = ["portikus-administrators"];
		const jar = new CookieJar();
		await loginAs(world.app, "alice", jar);
		// Signing in again with the same groups changes nothing.
		await loginAs(world.app, "alice", new CookieJar());
	} finally {
		alice.groups = groups;
	}

	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "user.role_changed")
		.execute();
	expect(rows).toHaveLength(1);
	const user = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", "alice")
		.executeTakeFirstOrThrow();
	expect(rows[0]?.target).toBe(user.id);
	expect(rows[0]?.actor).toBe("identity-provider");
	expect(rows[0]?.metadata).toEqual({
		from: "student",
		to: "administrator",
		source: "oidc",
	});
	// Nothing secret leaves (STACK.md §15): only these keys, all short values.
	expect(Object.keys(rows[0]?.metadata ?? {}).sort()).toEqual(["from", "source", "to"]);
});

/** A read key for the person signed in as this subject, and a way to ask whether it was revoked. */
async function keyForSubject(subject: string) {
	const user = await world.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	const made = await createApiKey(world.db, user.id, {
		name: "Laptop",
		scope: "read",
		periodDays: 30,
	});
	if (!made.ok) throw new Error(made.reason);
	return {
		userId: user.id,
		keyId: made.key.id,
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

dbTest(
	"a sign-in that lowers a person to student revokes their API keys, audited",
	async () => {
		const alice = world.mock.users.alice;
		if (!alice) throw new Error("mock user alice is missing");
		const groups = alice.groups;
		try {
			alice.groups = ["portikus-administrators"];
			await loginAs(world.app, "alice", new CookieJar());
			const key = await keyForSubject("alice");

			// Lowered, but still staff: keys keep working (SPEC.md section 24.13).
			alice.groups = ["portikus-instructors"];
			await loginAs(world.app, "alice", new CookieJar());
			expect(await key.revoked()).toBe(false);

			alice.groups = ["portikus-students"];
			await loginAs(world.app, "alice", new CookieJar());
			expect(await key.revoked()).toBe(true);

			const rows = await world.db
				.selectFrom("audit_events")
				.select(["actor", "target", "metadata"])
				.where("action", "=", "api_key.revoked")
				.execute();
			expect(rows).toEqual([
				{
					actor: "identity-provider",
					target: key.userId,
					metadata: expect.objectContaining({
						keyId: key.keyId,
						reason: "role_removed",
						source: "oidc",
					}),
				},
			]);
		} finally {
			alice.groups = groups;
		}
	},
);

dbTest("a sign-in that keeps or raises a role leaves keys alone", async () => {
	const alice = world.mock.users.alice;
	if (!alice) throw new Error("mock user alice is missing");
	const groups = alice.groups;
	try {
		alice.groups = ["portikus-instructors"];
		await loginAs(world.app, "alice", new CookieJar());
		const key = await keyForSubject("alice");
		await loginAs(world.app, "alice", new CookieJar());
		alice.groups = ["portikus-administrators"];
		await loginAs(world.app, "alice", new CookieJar());
		expect(await key.revoked()).toBe(false);
		const rows = await world.db
			.selectFrom("audit_events")
			.select("id")
			.where("action", "=", "api_key.revoked")
			.execute();
		expect(rows).toEqual([]);
	} finally {
		alice.groups = groups;
	}
});

dbTest("a first sign-in is not a role change", async () => {
	await loginAs(world.app, "alice", new CookieJar());
	const rows = await world.db
		.selectFrom("audit_events")
		.select("id")
		.where("action", "=", "user.role_changed")
		.execute();
	expect(rows).toHaveLength(0);
});

dbTest("a successful login writes an ok audit event", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	const rows = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "auth.login")
		.execute();
	expect(rows).toHaveLength(1);
	expect(rows[0]?.result).toBe("ok");
	expect(rows[0]?.actor).toMatch(/^user:/);
});

dbTest("the session cookie is HttpOnly, Lax, and path-scoped", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);
	expect(jar.get("portikus_session")).toBeTruthy();

	// The logout response carries the same cookie options as login.
	const out = await world.app.inject({
		method: "POST",
		url: "/auth/logout",
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
	const raw = String(out.headers["set-cookie"]);
	expect(raw).toMatch(/portikus_session=/);
	expect(raw).toMatch(/HttpOnly/i);
	expect(raw).toMatch(/SameSite=Lax/i);
	expect(raw).toMatch(/Path=\//);
	// PUBLIC_URL is http in tests, so the cookie must not be marked Secure.
	expect(raw).not.toMatch(/Secure/i);
});

dbTest("logout deletes the session and the next request is 401", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	const out = await world.app.inject({
		method: "POST",
		url: "/auth/logout",
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
	expect(out.statusCode).toBe(303);

	const sessions = await world.db.selectFrom("sessions").selectAll().execute();
	expect(sessions).toHaveLength(0);

	const me = await world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(401);
});

dbTest("deleting the session row revokes access at once", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	await world.db.deleteFrom("sessions").execute();

	const me = await world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(401);
});

dbTest("disabling the user revokes access at once", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	await world.db
		.updateTable("users")
		.set({ disabled_at: new Date().toISOString() })
		.execute();

	const me = await world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(401);
});

dbTest("the callback without a login cookie is 400", async () => {
	const res = await world.app.inject({
		method: "GET",
		url: "/auth/callback?code=abc&state=def",
	});
	expect(res.statusCode).toBe(400);
});

dbTest("GET /auth/login redirects to the provider", async () => {
	const res = await world.app.inject({ method: "GET", url: "/auth/login" });
	expect(res.statusCode).toBe(302);
	expect(res.headers.location).toContain(world.mock.issuer);
	expect(res.headers["set-cookie"]).toBeTruthy();
});

dbTest("an unsafe request from another origin is refused", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	const res = await world.app.inject({
		method: "POST",
		url: "/workspaces",
		headers: {
			cookie: jar.cookieHeader(),
			origin: "https://evil.example.com",
			"sec-fetch-site": "cross-site",
		},
	});
	expect(res.statusCode).toBe(403);
});

dbTest("logout accepts the browser's urlencoded form post", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);

	const out = await world.app.inject({
		method: "POST",
		url: "/auth/logout",
		headers: {
			...csrfHeaders(jar, PUBLIC_URL),
			"content-type": "application/x-www-form-urlencoded",
		},
		payload: "",
	});
	expect(out.statusCode).toBe(303);
	expect(String(out.headers["set-cookie"])).toMatch(/portikus_session=;/);

	const sessions = await world.db.selectFrom("sessions").selectAll().execute();
	expect(sessions).toHaveLength(0);
});

dbTest("an https public URL uses the __Host- cookie prefix", async () => {
	const config = {
		...testConfig(world.mock.issuer),
		PUBLIC_URL: "https://portikus.example.edu",
	};
	const secure = buildServer({
		db: world.db,
		config,
		logger: silentLogger(),
		oidc: createOidcClient(toAuthOptions(config)),
	});
	try {
		const res = await secure.inject({ method: "GET", url: "/auth/login" });
		const raw = String(res.headers["set-cookie"]);
		expect(raw).toMatch(/^__Host-portikus_login=/);
		expect(raw).toMatch(/Secure/i);
		expect(raw).toMatch(/Path=\//);
		expect(raw).not.toMatch(/Domain=/i);
	} finally {
		await secure.close();
	}
});

dbTest("a denied login records a prefixed actor and the client details", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "dave", jar);

	const row = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "auth.login")
		.where("result", "=", "denied")
		.executeTakeFirstOrThrow();
	expect(row.actor).toBe("subject:dave");
	expect((row.metadata as Record<string, unknown>).ip).toBeTruthy();
});

dbTest("logout writes an auth.logout audit row", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);
	await world.app.inject({
		method: "POST",
		url: "/auth/logout",
		headers: csrfHeaders(jar, PUBLIC_URL),
	});

	const row = await world.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "auth.logout")
		.executeTakeFirstOrThrow();
	expect(row.actor).toMatch(/^user:[0-9a-f-]{36}$/);
	expect(row.result).toBe("ok");
});

// --- One issuer (ADR 0031; SPEC.md section 5.1) ---

/** Sign `user` in under `overrides`; returns the status, the new user's role and the denial audit row. */
async function signInUnder(overrides: Partial<ApiConfig>, user: string) {
	const provider = buildTestServer(world.db, world.mock.issuer, overrides);
	await provider.ready();
	try {
		const jar = new CookieJar();
		const result = await loginAs(provider, user, jar);
		const row = await world.db
			.selectFrom("users")
			.select("role")
			.where("oidc_subject", "=", user)
			.executeTakeFirst();
		const denied = await world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "auth.login")
			.where("result", "=", "denied")
			.execute();
		return {
			status: result.status,
			session: jar.get("portikus_session"),
			role: row?.role ?? null,
			denied,
		};
	} finally {
		await provider.close();
	}
}

async function expectRefused(overrides: Partial<ApiConfig>, user: string) {
	const result = await signInUnder(overrides, user);
	expect(result.status).toBe(403);
	expect(result.session).toBeUndefined();
	expect(result.role).toBeNull();
	expect(result.denied).toHaveLength(1);
	expect(result.denied[0]?.actor).toBe(`subject:${user}`);
	// The tenant and domain refusal reasons are gone with their checks.
	const metadata = result.denied[0]?.metadata as Record<string, unknown>;
	expect(metadata.reason).toBeUndefined();
}

for (const defaultRole of ["none", "student"] as const) {
	dbTest(`OIDC_DEFAULT_ROLE=${defaultRole}: alice is a student by group`, async () => {
		const result = await signInUnder({ OIDC_DEFAULT_ROLE: defaultRole }, "alice");
		expect(result.status).toBe(302);
		expect(result.role).toBe("student");
	});

	dbTest(
		`OIDC_DEFAULT_ROLE=${defaultRole}: carol is an administrator by group`,
		async () => {
			const result = await signInUnder({ OIDC_DEFAULT_ROLE: defaultRole }, "carol");
			expect(result.status).toBe(302);
			expect(result.role).toBe("administrator");
		},
	);
}

dbTest("OIDC_DEFAULT_ROLE=none refuses dave, who has no group", async () => {
	await expectRefused({ OIDC_DEFAULT_ROLE: "none" }, "dave");
});

dbTest(
	"OIDC_DEFAULT_ROLE=student admits dave, who has no group, as a student",
	async () => {
		const result = await signInUnder({ OIDC_DEFAULT_ROLE: "student" }, "dave");
		expect(result.status).toBe(302);
		expect(result.role).toBe("student");
	},
);

dbTest("the login redirect carries no provider-specific hint", async () => {
	const res = await world.app.inject({ method: "GET", url: "/auth/login" });
	expect(new URL(String(res.headers.location)).searchParams.has("hd")).toBe(false);
});

dbTest("groups offered only in userinfo still decide the role", async () => {
	world.mock.users.uma = {
		sub: "uma",
		email: "uma@example.edu",
		name: "Uma Userinfo",
		groups: [],
		userinfoClaims: { groups: ["portikus-administrators"] },
	};
	await world.db
		.insertInto("account_invitations")
		.values({ email: "uma@example.edu", display_name: "Uma", role: "student" })
		.execute();
	try {
		const result = await signInUnder({ OIDC_DEFAULT_ROLE: "none" }, "uma");
		expect(result.status).toBe(302);
		expect(result.role).toBe("administrator");
	} finally {
		delete world.mock.users.uma;
	}
});

dbTest("a refused sign-in matches no existing account by email", async () => {
	// An account already holding dave's email must not let dave in.
	await world.db
		.insertInto("users")
		.values({
			oidc_issuer: DEX_ACCOUNT_ISSUER,
			oidc_subject: "someone-else",
			email: "dave@example.edu",
			display_name: "Existing",
			role: "student",
			provider_role: "student",
		})
		.execute();
	const result = await signInUnder({ OIDC_DEFAULT_ROLE: "none" }, "dave");
	expect(result.status).toBe(403);
	expect(result.session).toBeUndefined();
	const sessions = await world.db.selectFrom("sessions").select("id").execute();
	expect(sessions).toHaveLength(0);
});

dbTest(
	"a provider administrator's session works until 12 hours and then ends (SPEC.md section 24.13)",
	async () => {
		const jar = new CookieJar();
		await loginAs(world.app, "carol", jar);
		const me = () =>
			world.app.inject({
				method: "GET",
				url: "/auth/me",
				headers: { cookie: jar.cookieHeader() },
			});
		expect((await me()).json().role).toBe("administrator");
		expect(ELEVATED_SESSION_MAX_SECONDS).toBe(12 * 3600);

		const ageSession = (seconds: number) =>
			world.db
				.updateTable("sessions")
				.set({
					created_at: new Date(Date.now() - seconds * 1000).toISOString(),
				} as never)
				.execute();
		await ageSession(ELEVATED_SESSION_MAX_SECONDS - 60);
		expect((await me()).json().role).toBe("administrator");

		await ageSession(ELEVATED_SESSION_MAX_SECONDS);
		expect((await me()).statusCode).toBe(401);
	},
);

async function loginRedirectAfter(cookie: string): Promise<URL> {
	const res = await world.app.inject({
		method: "GET",
		url: "/auth/login",
		headers: { cookie },
	});
	return new URL(String(res.headers.location));
}

dbTest(
	"signing in again skips Dex's chooser with the connector last used",
	async () => {
		const jar = new CookieJar();
		await loginAs(world.app, "lena", jar);
		const url = await loginRedirectAfter(jar.cookieHeader());
		expect(url.searchParams.get("connector_id")).toBe("local");
	},
);

dbTest("an account outside Dex's subject encoding names no connector", async () => {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);
	const url = await loginRedirectAfter(jar.cookieHeader());
	expect(url.searchParams.has("connector_id")).toBe(false);
});

dbTest("an unsigned connector cookie is ignored", async () => {
	const url = await loginRedirectAfter("portikus_connector=evil");
	expect(url.searchParams.has("connector_id")).toBe(false);
});

dbTest(
	"a failed Dex sign-in logs the library's error code and name and nothing it received",
	async () => {
		const { logger, lines } = collectingLogger("debug");
		const logged = buildTestServer(world.db, world.mock.issuer, {}, logger);
		try {
			await logged.ready();
			const start = await logged.inject({ method: "GET", url: "/auth/login" });
			const cookie = String(start.headers["set-cookie"]).split(";")[0] ?? "";
			const state = new URL(String(start.headers.location)).searchParams.get("state");
			const secretCode = "code-that-must-not-be-logged";
			const res = await logged.inject({
				method: "GET",
				url: `/auth/callback?code=${secretCode}&state=${state}`,
				headers: { cookie },
			});
			expect(res.statusCode).toBe(401);

			const refused = lines.find((line) => line.reason === "oidc_failed");
			expect(refused).toMatchObject({
				level: "warn",
				errorName: "ResponseBodyError",
				errorCode: "OAUTH_RESPONSE_BODY_ERROR",
			});
			const everything = JSON.stringify(lines);
			expect(everything).not.toContain(secretCode);
			expect(everything).not.toContain(String(state));
			expect(everything).not.toContain(
				testConfig(world.mock.issuer).OIDC_CLIENT_SECRET,
			);
			expect(everything).not.toContain('"cause"');
			expect(everything).not.toContain('"stack"');
		} finally {
			await logged.close();
		}
	},
);
