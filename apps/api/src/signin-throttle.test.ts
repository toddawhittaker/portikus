import { createOidcClient } from "@portikus/auth";
import type { Database } from "@portikus/db";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { toAuthOptions } from "./auth-options.js";
import { buildServer } from "./server.js";
import { createSigninThrottle, isDexConnectorStart } from "./signin-throttle.js";
import {
	type FakeLms,
	ltiLaunch,
	resourceLinkClaims,
	sessionCookieOf,
	startFakeLms,
} from "./testing/lti-launch.js";
import { PUBLIC_URL, testConfig, useApiWorld } from "./testing/test-support.js";

/** The sign-in rate limit (SPEC.md section 5.3). */

function fixture(db: Kysely<Database>) {
	let clock = 1_000_000;
	const throttle = createSigninThrottle({
		db,
		logger: collectingLogger("debug").logger,
		startLimitPerMinute: 150,
		passwordLimitPer10Minutes: 30,
		now: () => clock,
	});
	return { throttle, advance: (ms: number) => (clock += ms) };
}

describe("which Dex pages count as a sign-in start (ADR 0053)", () => {
	test.each([
		"/dex/auth/local?client_id=portikus&state=s",
		"/dex/auth/local/",
		"/dex/auth/loc%61l",
		"//dex/auth/local",
		"/dex//auth/ldap",
		// Counting a doubtful spelling errs toward refusing.
		"/dex/auth/%2Flocal",
	])("%s is counted", (uri) => {
		expect(isDexConnectorStart(uri)).toBe(true);
	});

	test.each([
		"/dex/auth",
		"/dex/auth?client_id=portikus",
		"/dex/auth/local/login",
		"/dex/auth/local/callback",
		"/dex/auth/%zz",
		"/dex/token",
	])("%s is not counted", (uri) => {
		expect(isDexConnectorStart(uri)).toBe(false);
	});
});

// Sign-in starts stay in this process, so these need no database (ADR 0053).
describe("sign-in starts", () => {
	const noDb = {} as Kysely<Database>;

	test("lets a lab of 30 sign in at five starts each, refuses the 151st start, and only for that address", () => {
		const { throttle } = fixture(noDb);
		for (let i = 0; i < 150; i += 1)
			expect(throttle.checkStart("198.51.100.1").allowed).toBe(true);
		expect(throttle.checkStart("198.51.100.1").allowed).toBe(false);
		expect(throttle.checkStart("198.51.100.2").allowed).toBe(true);
	});

	test("a new minute starts a new window", () => {
		const { throttle, advance } = fixture(noDb);
		for (let i = 0; i < 151; i += 1) throttle.checkStart("198.51.100.1");
		advance(60_000);
		expect(throttle.checkStart("198.51.100.1").allowed).toBe(true);
	});

	test("asks for an audit row once per address per window", () => {
		const { throttle, advance } = fixture(noDb);
		for (let i = 0; i < 150; i += 1) throttle.checkStart("198.51.100.1");
		expect(throttle.checkStart("198.51.100.1")).toMatchObject({
			allowed: false,
			firstRefusal: true,
		});
		expect(throttle.checkStart("198.51.100.1")).toMatchObject({
			allowed: false,
			firstRefusal: false,
		});
		advance(60_000);
		for (let i = 0; i < 150; i += 1) throttle.checkStart("198.51.100.1");
		expect(throttle.checkStart("198.51.100.1")).toMatchObject({
			allowed: false,
			firstRefusal: true,
		});
	});
});

dbDescribe("password guesses, counted in PostgreSQL", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});

	afterAll(async () => {
		await t.close();
	});

	beforeEach(async () => {
		await t.truncate();
	});

	async function allowed(decision: Promise<{ allowed: boolean }>): Promise<boolean> {
		return (await decision).allowed;
	}

	test("refuses the 31st password attempt in ten minutes from one address", async () => {
		const { throttle, advance } = fixture(t.db);
		for (let i = 0; i < 30; i += 1)
			expect(await allowed(throttle.passwordAttempt("198.51.100.1"))).toBe(true);
		expect(await allowed(throttle.passwordAttempt("198.51.100.1"))).toBe(false);
		advance(9 * 60_000);
		expect(await allowed(throttle.passwordAttempt("198.51.100.1"))).toBe(false);
		advance(60_000);
		expect(await allowed(throttle.passwordAttempt("198.51.100.1"))).toBe(true);
	});

	test("other clients' failures never refuse a fresh client (SPEC.md 24.13)", async () => {
		const { throttle } = fixture(t.db);
		// Five addresses each use up their allowance.
		await Promise.all(
			Array.from({ length: 5 }, async (_, a) => {
				for (let i = 0; i < 31; i += 1) await throttle.passwordAttempt(`10.0.${a}.1`);
			}),
		);
		expect(await allowed(throttle.passwordAttempt("10.0.0.1"))).toBe(false);
		expect(await allowed(throttle.passwordAttempt("203.0.113.99"))).toBe(true);
		expect(await allowed(throttle.accountAttempt("fresh@example.edu"))).toBe(true);
	});

	test("an IPv6 /64 counts as one address; the next /64 is apart", async () => {
		const { throttle } = fixture(t.db);
		for (let i = 0; i < 30; i += 1) {
			expect(
				await allowed(
					throttle.passwordAttempt(`2001:db8:1:2::${(i + 1).toString(16)}`),
				),
			).toBe(true);
		}
		expect(
			await allowed(throttle.passwordAttempt("2001:db8:1:2:ffff:ffff:ffff:ffff")),
		).toBe(false);
		expect(await allowed(throttle.passwordAttempt("2001:db8:1:3::1"))).toBe(true);
	});

	test("counts tries per account, without case, and refuses the eleventh", async () => {
		const { throttle, advance } = fixture(t.db);
		for (let i = 0; i < 10; i += 1) {
			const login = i % 2 ? "alice@example.edu" : "ALICE@example.edu";
			expect(await allowed(throttle.accountAttempt(login))).toBe(true);
		}
		expect(await throttle.accountAttempt("alice@example.edu")).toEqual({
			allowed: false,
			audit: true,
			receipt: null,
		});
		expect((await throttle.accountAttempt("alice@example.edu")).audit).toBe(false);
		expect(await allowed(throttle.accountAttempt("bob@example.edu"))).toBe(true);
		advance(10 * 60_000);
		expect(await allowed(throttle.accountAttempt("alice@example.edu"))).toBe(true);
	});

	test("a try given back does not count toward the account limit", async () => {
		const { throttle } = fixture(t.db);
		for (let i = 0; i < 50; i += 1) {
			const decision = await throttle.accountAttempt("alice@example.edu");
			expect(decision.allowed).toBe(true);
			if (decision.receipt) await throttle.giveBack(decision.receipt);
		}
		await throttle.accountFailed("alice@example.edu");
		for (let i = 0; i < 9; i += 1) await throttle.accountAttempt("alice@example.edu");
		expect(await allowed(throttle.accountAttempt("alice@example.edu"))).toBe(false);
	});

	test("right passwords given back never fill an address's limit (SPEC.md 24.13)", async () => {
		const { throttle } = fixture(t.db);
		for (let i = 0; i < 100; i += 1) {
			const decision = await throttle.passwordAttempt("198.51.100.1");
			expect(decision.allowed).toBe(true);
			if (decision.receipt) await throttle.giveBack(decision.receipt);
		}
	});

	test("an address receipt gives back the address count, not the account's", async () => {
		const { throttle } = fixture(t.db);
		const post = await throttle.passwordAttempt("198.51.100.1");
		const account = await throttle.accountAttempt("198.51.100.1");
		if (!post.receipt || !account.receipt) throw new Error("expected receipts");
		await throttle.giveBack(post.receipt);
		const rows = await t.db
			.selectFrom("signin_counters")
			.select(["scope", "count"])
			.orderBy("scope")
			.execute();
		expect(rows).toEqual([
			{ scope: "password", count: 0 },
			{ scope: "password-account", count: 1 },
		]);
	});

	test("a restart keeps the counts: a new throttle on the same database still refuses", async () => {
		const before = fixture(t.db).throttle;
		for (let i = 0; i < 30; i += 1) await before.passwordAttempt("198.51.100.1");
		const after = fixture(t.db).throttle;
		expect(await allowed(after.passwordAttempt("198.51.100.1"))).toBe(false);
	});

	test("one address making 400 password attempts does not stop another address", async () => {
		const { throttle } = fixture(t.db);
		await Promise.all(
			Array.from({ length: 400 }, () => throttle.passwordAttempt("198.51.100.1")),
		);
		expect(await allowed(throttle.passwordAttempt("198.51.100.2"))).toBe(true);
	});

	test("password attempts and sign-in starts are counted apart", async () => {
		const { throttle } = fixture(t.db);
		for (let i = 0; i < 30; i += 1) await throttle.passwordAttempt("198.51.100.1");
		expect(throttle.checkStart("198.51.100.1").allowed).toBe(true);
	});
});

dbDescribe("the API's sign-in throttle", () => {
	const world = useApiWorld();

	async function throttledRows() {
		return world.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "auth.throttled")
			.execute();
	}

	test("the 151st GET /auth/login in a minute is 429 RATE_LIMITED; another address is unaffected", async () => {
		for (let i = 0; i < 150; i += 1) {
			const res = await world.app.inject({
				url: "/auth/login",
				remoteAddress: "203.0.113.7",
			});
			expect(res.statusCode).toBe(302);
		}
		const refused = await world.app.inject({
			url: "/auth/login",
			remoteAddress: "203.0.113.7",
		});
		expect(refused.statusCode).toBe(429);
		expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
		await world.app.inject({ url: "/auth/login", remoteAddress: "203.0.113.7" });

		const other = await world.app.inject({
			url: "/auth/login",
			remoteAddress: "203.0.113.8",
		});
		expect(other.statusCode).toBe(302);

		const rows = await throttledRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.result).toBe("denied");
		expect(rows[0]?.metadata).toMatchObject({
			ip: "203.0.113.7",
			scope: "signin-start",
		});
	});

	test("only /auth/login and /lti/login count as sign-in starts", async () => {
		for (let i = 0; i < 149; i += 1) {
			await world.app.inject({ url: "/auth/login", remoteAddress: "203.0.113.9" });
		}
		// The callback, the LTI launch and Dex's page asks are not starts.
		const callback = await world.app.inject({
			url: "/auth/callback",
			remoteAddress: "203.0.113.9",
		});
		expect(callback.statusCode).not.toBe(429);
		const launch = await world.app.inject({
			method: "POST",
			url: "/lti/launch",
			remoteAddress: "203.0.113.9",
		});
		expect(launch.statusCode).not.toBe(429);
		const ask = await world.app.inject({
			url: "/edge/signin-throttle?scope=start",
			headers: { "x-forwarded-for": "203.0.113.9" },
		});
		expect(ask.statusCode).toBe(204);

		const login = await world.app.inject({
			url: "/lti/login",
			remoteAddress: "203.0.113.9",
		});
		expect(login.statusCode).not.toBe(429);
		const refused = await world.app.inject({
			url: "/auth/login",
			remoteAddress: "203.0.113.9",
		});
		expect(refused.statusCode).toBe(429);
	});

	function dexAsk(address: string, uri: string) {
		return world.app.inject({
			url: "/edge/signin-throttle?scope=start",
			headers: { "x-forwarded-for": address, "x-forwarded-uri": uri },
		});
	}

	test("the 151st GET of a Dex connector page from one address in a minute is 429; another address is unaffected", async () => {
		for (let i = 0; i < 150; i += 1) {
			expect(
				(await dexAsk("203.0.113.20", `/dex/auth/local?state=${i}`)).statusCode,
			).toBe(204);
		}
		const refused = await dexAsk("203.0.113.20", "/dex/auth/local?state=x");
		expect(refused.statusCode).toBe(429);
		expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
		expect((await dexAsk("203.0.113.21", "/dex/auth/local")).statusCode).toBe(204);
		expect(await throttledRows()).toHaveLength(1);
	});

	test("only the connector page is counted, not bare /dex/auth or the form post's page", async () => {
		for (let i = 0; i < 150; i += 1) await dexAsk("203.0.113.22", "/dex/auth/local");
		expect((await dexAsk("203.0.113.22", "/dex/auth")).statusCode).toBe(204);
		expect(
			(await dexAsk("203.0.113.22", "/dex/auth/local/login?back=")).statusCode,
		).toBe(204);
		expect((await dexAsk("203.0.113.22", "/dex/auth/loc%61l")).statusCode).toBe(429);
	});

	function protocolAsk(address: string, uri: string) {
		return world.app.inject({
			url: "/edge/signin-throttle?scope=protocol",
			headers: { "x-forwarded-for": address, "x-forwarded-uri": uri },
		});
	}

	test("the public Dex callback and token count against the anonymous limit of 600 a minute (SPEC.md 24.13)", async () => {
		for (let i = 0; i < 300; i += 1) {
			expect(
				(await protocolAsk("203.0.113.30", `/dex/callback?code=${i}`)).statusCode,
			).toBe(204);
			expect((await protocolAsk("203.0.113.30", "/dex/token")).statusCode).toBe(204);
		}
		const token = await protocolAsk("203.0.113.30", "/dex/token");
		expect(token.statusCode).toBe(429);
		expect(token.json()).toMatchObject({ code: "RATE_LIMITED" });
		expect((await protocolAsk("203.0.113.30", "/dex/callback?code=x")).statusCode).toBe(
			429,
		);
		expect((await protocolAsk("203.0.113.31", "/dex/token")).statusCode).toBe(204);
		// The anonymous limit writes no audit row (SPEC.md 24.13).
		expect(await throttledRows()).toEqual([]);
	});

	test("/edge/signin-throttle answers only a loopback peer", async () => {
		const res = await world.app.inject({
			url: "/edge/signin-throttle",
			remoteAddress: "203.0.113.7",
			headers: { "x-forwarded-uri": "/dex/auth/local/login" },
		});
		expect(res.statusCode).toBe(403);
	});
});

/**
 * Clients behind one address can slow each other's password sign-ins, but
 * never an existing session or an LMS launch (SPEC.md sections 5.3, 24.13).
 */
dbDescribe("a shared address with its password budget spent", () => {
	let testDb: TestDb;
	let lms: FakeLms;
	let app: FastifyInstance;

	beforeAll(async () => {
		lms = await startFakeLms();
		testDb = await createTestDb();
	});

	afterAll(async () => {
		await lms.close();
		await testDb.close();
	});

	beforeEach(async () => {
		await testDb.truncate();
		// No Dex answers here: a refused post never reaches it.
		const config = testConfig("http://127.0.0.1:1/unused", {
			DEX_HTTP_URL: "http://127.0.0.1:1",
		});
		app = buildServer({
			db: testDb.db,
			config,
			logger: silentLogger(),
			oidc: createOidcClient(toAuthOptions(config)),
			lti: { platforms: [lms.platform], toolKeyPem: null },
		});
		await app.ready();
		return () => app.close();
	});

	// Every request here comes from the injected peer, 127.0.0.1, with no
	// forwarded address, so all of them share that one address.
	const SHARED = "127.0.0.1";

	function passwordPost() {
		return app.inject({
			method: "POST",
			url: "/dex/auth/local/login?back=&state=s1",
			headers: {
				origin: PUBLIC_URL,
				"content-type": "application/x-www-form-urlencoded",
			},
			payload: new URLSearchParams({
				login: "someone@example.edu",
				password: "wrong",
			}).toString(),
		});
	}

	test("an existing session and an LMS launch from that address still work", async () => {
		const first = await ltiLaunch(app, lms, (nonce) =>
			resourceLinkClaims({ sub: "sam-1" }, nonce),
		);
		expect(first.statusCode).toBe(303);
		const session = sessionCookieOf(first);
		expect(session).toBeDefined();

		const spender = createSigninThrottle({
			db: testDb.db,
			logger: silentLogger(),
			startLimitPerMinute: 150,
			passwordLimitPer10Minutes: 30,
		});
		for (let i = 0; i < 30; i += 1) await spender.passwordAttempt(SHARED);
		expect((await passwordPost()).statusCode).toBe(429);

		const me = await app.inject({
			url: "/auth/me",
			cookies: { portikus_session: session ?? "" },
		});
		expect(me.statusCode).toBe(200);

		const launch = await ltiLaunch(app, lms, (nonce) =>
			resourceLinkClaims({ sub: "sam-2" }, nonce),
		);
		expect(launch.statusCode).toBe(303);
		expect(sessionCookieOf(launch)).toBeDefined();
	});
});

dbDescribe(
	"a throttled sign-in start's audit row (SPEC.md section 24.11, #2762)",
	() => {
		let testDb: TestDb;
		let app: FastifyInstance;
		let lines: Record<string, unknown>[];

		beforeAll(async () => {
			testDb = await createTestDb();
		});

		afterAll(async () => {
			await testDb.close();
		});

		beforeEach(async () => {
			await testDb.truncate();
			const config = testConfig("http://127.0.0.1:1/unused", {
				SIGNIN_START_LIMIT_PER_MINUTE: 1,
			});
			const collected = collectingLogger("debug");
			lines = collected.lines;
			app = buildServer({
				db: testDb.db,
				config,
				logger: collected.logger,
				oidc: createOidcClient(toAuthOptions(config)),
			});
			await app.ready();
			return () => app.close();
		});

		test("carries the request ID of the refused request's log line", async () => {
			const ask = () =>
				app.inject({
					url: "/edge/signin-throttle?scope=start",
					headers: {
						"x-forwarded-for": "203.0.113.40",
						"x-forwarded-uri": "/dex/auth/local",
					},
				});
			expect((await ask()).statusCode).toBe(204);
			expect((await ask()).statusCode).toBe(429);
			const row = await testDb.db
				.selectFrom("audit_events")
				.select("request_id")
				.where("action", "=", "auth.throttled")
				.executeTakeFirstOrThrow();
			const refused = lines.find((l) => l.msg === "request" && l.status === 429);
			expect(refused?.reqId).toEqual(expect.any(String));
			expect(row.request_id).toBe(refused?.reqId);
		});
	},
);
