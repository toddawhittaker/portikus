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
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { ApiConfig } from "@portikus/config";
import { createTestDb, hasTestDb, type TestDb } from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import { buildTestServer, PUBLIC_URL, testConfig } from "../testing/test-support.js";

const skip = !hasTestDb();
let testDb: TestDb;
let mock: MockOidcProvider;
let app: FastifyInstance;

beforeAll(async () => {
	if (skip) return;
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
});

afterAll(async () => {
	if (skip) return;
	await testDb.close();
	await mock.close();
});

beforeEach(async () => {
	if (skip) return;
	await testDb.truncate();
	app = buildTestServer(testDb.db, mock.issuer);
	await app.ready();
	return async () => {
		await app.close();
	};
});

test.skipIf(skip)("GET /auth/me without a session is 401", async () => {
	const res = await app.inject({ method: "GET", url: "/auth/me" });
	expect(res.statusCode).toBe(401);
	expect(res.json().code).toBe("UNAUTHORIZED");
});

test.skipIf(skip)("a student can sign in and see themselves", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);

	const me = await app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(200);
	expect(me.json().role).toBe("student");
	expect(me.json().displayName).toBeTruthy();
	expect(me.json().signInName).toBe("alice");
});

test.skipIf(skip)("after an address move Dex signs into the same account", async () => {
	// The site moves: Dex is served from a new URL (SPEC.md section 5.1).
	const moved = await startMockOidcProvider({
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
	const movedApp = buildTestServer(testDb.db, moved.issuer);
	try {
		await movedApp.ready();
		expect(moved.issuer).not.toBe(mock.issuer);
		expect((await loginAs(app, "alice", new CookieJar())).location).toBe("/");
		const before = await testDb.db.selectFrom("users").select("id").execute();
		expect((await loginAs(movedApp, "alice", new CookieJar())).location).toBe("/");
		const after = await testDb.db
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

test.skipIf(skip)(
	"the sign-in name is the username, or the subject when there is none",
	async () => {
		const jar = new CookieJar();
		await loginAs(app, "alice", jar);
		const me = () =>
			app.inject({
				method: "GET",
				url: "/auth/me",
				headers: { cookie: jar.cookieHeader() },
			});

		// A Dex subject is an opaque blob, so the username is what a student recognises.
		await testDb.db
			.updateTable("users")
			.set({ oidc_subject: "CiQwOGE4Njg0Yi1kYjg4", preferred_username: "alice7" })
			.execute();
		expect((await me()).json().signInName).toBe("alice7");

		await testDb.db.updateTable("users").set({ preferred_username: "" }).execute();
		expect((await me()).json().signInName).toBe("CiQwOGE4Njg0Yi1kYjg4");

		await testDb.db.updateTable("users").set({ preferred_username: null }).execute();
		expect((await me()).json().signInName).toBe("CiQwOGE4Njg0Yi1kYjg4");
	},
);

test.skipIf(skip)("the admin group maps to the administrator role", async () => {
	const jar = new CookieJar();
	await loginAs(app, "carol", jar);

	const me = await app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.json().role).toBe("administrator");
});

test.skipIf(skip)("a user in neither group is refused with 403", async () => {
	const jar = new CookieJar();
	const result = await loginAs(app, "dave", jar);
	expect(result.status).toBe(403);
	expect(jar.get("portikus_session")).toBeUndefined();

	const users = await testDb.db.selectFrom("users").selectAll().execute();
	expect(users).toHaveLength(0);

	const denied = await testDb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "auth.login")
		.where("result", "=", "denied")
		.execute();
	expect(denied).toHaveLength(1);
});

test.skipIf(skip)(
	"a role change at sign-in is audited as user.role_changed",
	async () => {
		const alice = mock.users.alice;
		if (!alice) throw new Error("mock user alice is missing");
		const groups = alice.groups;
		await loginAs(app, "alice", new CookieJar());
		try {
			alice.groups = ["portikus-administrators"];
			const jar = new CookieJar();
			await loginAs(app, "alice", jar);
			// Signing in again with the same groups changes nothing.
			await loginAs(app, "alice", new CookieJar());
		} finally {
			alice.groups = groups;
		}

		const rows = await testDb.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "user.role_changed")
			.execute();
		expect(rows).toHaveLength(1);
		const user = await testDb.db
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
		expect(Object.keys(rows[0]?.metadata ?? {}).sort()).toEqual([
			"from",
			"source",
			"to",
		]);
	},
);

/** A read key for the person signed in as this subject, and a way to ask whether it was revoked. */
async function keyForSubject(subject: string) {
	const user = await testDb.db
		.selectFrom("users")
		.select("id")
		.where("oidc_subject", "=", subject)
		.executeTakeFirstOrThrow();
	const made = await createApiKey(testDb.db, user.id, {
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
				await testDb.db
					.selectFrom("api_keys")
					.select("revoked_at")
					.where("id", "=", made.key.id)
					.executeTakeFirstOrThrow()
			).revoked_at !== null,
	};
}

test.skipIf(skip)(
	"a sign-in that lowers a person to student revokes their API keys, audited",
	async () => {
		const alice = mock.users.alice;
		if (!alice) throw new Error("mock user alice is missing");
		const groups = alice.groups;
		try {
			alice.groups = ["portikus-administrators"];
			await loginAs(app, "alice", new CookieJar());
			const key = await keyForSubject("alice");

			// Lowered, but still staff: keys keep working (SPEC.md section 24.13).
			alice.groups = ["portikus-instructors"];
			await loginAs(app, "alice", new CookieJar());
			expect(await key.revoked()).toBe(false);

			alice.groups = ["portikus-students"];
			await loginAs(app, "alice", new CookieJar());
			expect(await key.revoked()).toBe(true);

			const rows = await testDb.db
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

test.skipIf(skip)(
	"a sign-in that keeps or raises a role leaves keys alone",
	async () => {
		const alice = mock.users.alice;
		if (!alice) throw new Error("mock user alice is missing");
		const groups = alice.groups;
		try {
			alice.groups = ["portikus-instructors"];
			await loginAs(app, "alice", new CookieJar());
			const key = await keyForSubject("alice");
			await loginAs(app, "alice", new CookieJar());
			alice.groups = ["portikus-administrators"];
			await loginAs(app, "alice", new CookieJar());
			expect(await key.revoked()).toBe(false);
			const rows = await testDb.db
				.selectFrom("audit_events")
				.select("id")
				.where("action", "=", "api_key.revoked")
				.execute();
			expect(rows).toEqual([]);
		} finally {
			alice.groups = groups;
		}
	},
);

test.skipIf(skip)("a first sign-in is not a role change", async () => {
	await loginAs(app, "alice", new CookieJar());
	const rows = await testDb.db
		.selectFrom("audit_events")
		.select("id")
		.where("action", "=", "user.role_changed")
		.execute();
	expect(rows).toHaveLength(0);
});

test.skipIf(skip)("a successful login writes an ok audit event", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);

	const rows = await testDb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "auth.login")
		.execute();
	expect(rows).toHaveLength(1);
	expect(rows[0]?.result).toBe("ok");
	expect(rows[0]?.actor).toMatch(/^user:/);
});

test.skipIf(skip)("the session cookie is HttpOnly, Lax, and path-scoped", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);
	expect(jar.get("portikus_session")).toBeTruthy();

	// The logout response carries the same cookie options as login.
	const out = await app.inject({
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

test.skipIf(skip)(
	"logout deletes the session and the next request is 401",
	async () => {
		const jar = new CookieJar();
		await loginAs(app, "alice", jar);

		const out = await app.inject({
			method: "POST",
			url: "/auth/logout",
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
		expect(out.statusCode).toBe(303);

		const sessions = await testDb.db.selectFrom("sessions").selectAll().execute();
		expect(sessions).toHaveLength(0);

		const me = await app.inject({
			method: "GET",
			url: "/auth/me",
			headers: { cookie: jar.cookieHeader() },
		});
		expect(me.statusCode).toBe(401);
	},
);

test.skipIf(skip)("deleting the session row revokes access at once", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);

	await testDb.db.deleteFrom("sessions").execute();

	const me = await app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(401);
});

test.skipIf(skip)("disabling the user revokes access at once", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);

	await testDb.db
		.updateTable("users")
		.set({ disabled_at: new Date().toISOString() })
		.execute();

	const me = await app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: jar.cookieHeader() },
	});
	expect(me.statusCode).toBe(401);
});

test.skipIf(skip)("the callback without a login cookie is 400", async () => {
	const res = await app.inject({
		method: "GET",
		url: "/auth/callback?code=abc&state=def",
	});
	expect(res.statusCode).toBe(400);
});

test.skipIf(skip)("GET /auth/login redirects to the provider", async () => {
	const res = await app.inject({ method: "GET", url: "/auth/login" });
	expect(res.statusCode).toBe(302);
	expect(res.headers.location).toContain(mock.issuer);
	expect(res.headers["set-cookie"]).toBeTruthy();
});

test.skipIf(skip)("an unsafe request from another origin is refused", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);

	const res = await app.inject({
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

test.skipIf(skip)("logout accepts the browser's urlencoded form post", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);

	const out = await app.inject({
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

	const sessions = await testDb.db.selectFrom("sessions").selectAll().execute();
	expect(sessions).toHaveLength(0);
});

test.skipIf(skip)("an https public URL uses the __Host- cookie prefix", async () => {
	const config = {
		...testConfig(mock.issuer),
		PUBLIC_URL: "https://portikus.example.edu",
	};
	const secure = buildServer({
		db: testDb.db,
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

test.skipIf(skip)(
	"a denied login records a prefixed actor and the client details",
	async () => {
		const jar = new CookieJar();
		await loginAs(app, "dave", jar);

		const row = await testDb.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "auth.login")
			.where("result", "=", "denied")
			.executeTakeFirstOrThrow();
		expect(row.actor).toBe("subject:dave");
		expect((row.metadata as Record<string, unknown>).ip).toBeTruthy();
	},
);

test.skipIf(skip)("logout writes an auth.logout audit row", async () => {
	const jar = new CookieJar();
	await loginAs(app, "alice", jar);
	await app.inject({
		method: "POST",
		url: "/auth/logout",
		headers: csrfHeaders(jar, PUBLIC_URL),
	});

	const row = await testDb.db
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
	const provider = buildTestServer(testDb.db, mock.issuer, overrides);
	await provider.ready();
	try {
		const jar = new CookieJar();
		const result = await loginAs(provider, user, jar);
		const row = await testDb.db
			.selectFrom("users")
			.select("role")
			.where("oidc_subject", "=", user)
			.executeTakeFirst();
		const denied = await testDb.db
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
	test.skipIf(skip)(
		`OIDC_DEFAULT_ROLE=${defaultRole}: alice is a student by group`,
		async () => {
			const result = await signInUnder({ OIDC_DEFAULT_ROLE: defaultRole }, "alice");
			expect(result.status).toBe(302);
			expect(result.role).toBe("student");
		},
	);

	test.skipIf(skip)(
		`OIDC_DEFAULT_ROLE=${defaultRole}: carol is an administrator by group`,
		async () => {
			const result = await signInUnder({ OIDC_DEFAULT_ROLE: defaultRole }, "carol");
			expect(result.status).toBe(302);
			expect(result.role).toBe("administrator");
		},
	);
}

test.skipIf(skip)("OIDC_DEFAULT_ROLE=none refuses dave, who has no group", async () => {
	await expectRefused({ OIDC_DEFAULT_ROLE: "none" }, "dave");
});

test.skipIf(skip)(
	"OIDC_DEFAULT_ROLE=student admits dave, who has no group, as a student",
	async () => {
		const result = await signInUnder({ OIDC_DEFAULT_ROLE: "student" }, "dave");
		expect(result.status).toBe(302);
		expect(result.role).toBe("student");
	},
);

test.skipIf(skip)("the login redirect carries no provider-specific hint", async () => {
	const res = await app.inject({ method: "GET", url: "/auth/login" });
	expect(new URL(String(res.headers.location)).searchParams.has("hd")).toBe(false);
});

test.skipIf(skip)("groups offered only in userinfo still decide the role", async () => {
	mock.users.uma = {
		sub: "uma",
		email: "uma@example.edu",
		name: "Uma Userinfo",
		groups: [],
		userinfoClaims: { groups: ["portikus-administrators"] },
	};
	await testDb.db
		.insertInto("account_invitations")
		.values({ email: "uma@example.edu", display_name: "Uma", role: "student" })
		.execute();
	try {
		const result = await signInUnder({ OIDC_DEFAULT_ROLE: "none" }, "uma");
		expect(result.status).toBe(302);
		expect(result.role).toBe("administrator");
	} finally {
		delete mock.users.uma;
	}
});

test.skipIf(skip)(
	"a refused sign-in matches no existing account by email",
	async () => {
		// An account already holding dave's email must not let dave in.
		await testDb.db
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
		const sessions = await testDb.db.selectFrom("sessions").select("id").execute();
		expect(sessions).toHaveLength(0);
	},
);

test.skipIf(skip)(
	"a provider administrator's session works until 12 hours and then ends (SPEC.md section 24.13)",
	async () => {
		const jar = new CookieJar();
		await loginAs(app, "carol", jar);
		const me = () =>
			app.inject({
				method: "GET",
				url: "/auth/me",
				headers: { cookie: jar.cookieHeader() },
			});
		expect((await me()).json().role).toBe("administrator");
		expect(ELEVATED_SESSION_MAX_SECONDS).toBe(12 * 3600);

		const ageSession = (seconds: number) =>
			testDb.db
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
	const res = await app.inject({
		method: "GET",
		url: "/auth/login",
		headers: { cookie },
	});
	return new URL(String(res.headers.location));
}

test.skipIf(skip)(
	"signing in again skips Dex's chooser with the connector last used",
	async () => {
		const jar = new CookieJar();
		await loginAs(app, "lena", jar);
		const url = await loginRedirectAfter(jar.cookieHeader());
		expect(url.searchParams.get("connector_id")).toBe("local");
	},
);

test.skipIf(skip)(
	"an account outside Dex's subject encoding names no connector",
	async () => {
		const jar = new CookieJar();
		await loginAs(app, "alice", jar);
		const url = await loginRedirectAfter(jar.cookieHeader());
		expect(url.searchParams.has("connector_id")).toBe(false);
	},
);

test.skipIf(skip)("an unsigned connector cookie is ignored", async () => {
	const url = await loginRedirectAfter("portikus_connector=evil");
	expect(url.searchParams.has("connector_id")).toBe(false);
});

test.skipIf(skip)(
	"a failed Dex sign-in logs the library's error code and name and nothing it received",
	async () => {
		const { logger, lines } = collectingLogger("debug");
		const logged = buildTestServer(testDb.db, mock.issuer, {}, logger);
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
			expect(everything).not.toContain(testConfig(mock.issuer).OIDC_CLIENT_SECRET);
			expect(everything).not.toContain('"cause"');
			expect(everything).not.toContain('"stack"');
		} finally {
			await logged.close();
		}
	},
);
