import { randomBytes } from "node:crypto";
import { type AuthOptions, createSession } from "@portikus/auth";
import type { Database } from "@portikus/db";
import {
	createTestDb,
	dbDescribe,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
	ANONYMOUS_ROUTES,
	API_KEY_REQUESTS_PER_MINUTE,
	addressKey,
	apiKeyLimit,
	check,
	createCounter,
	createRecentMisses,
	missKey,
	RECENT_MISS_ADDRESSES,
	RECENT_MISS_MS,
	RECENT_MISSES_PER_ADDRESS,
	registerAnonymousLimit,
} from "./rate-limit.js";
import { rotateSession } from "./sessions/rotate.js";
import { registerSigninThrottle } from "./signin-throttle.js";
import { buildTestServer, PUBLIC_URL, testConfig } from "./testing/test-support.js";

describe("the fixed-window counter (ADR 0034 ruling 15)", () => {
	function fixture(limit = 3, windowMs = 60_000) {
		let clock = 1_000_000;
		const counter = createCounter(limit, windowMs, () => clock);
		return { counter, advance: (ms: number) => (clock += ms) };
	}

	test("lets the limit through and refuses the next one, for that key only", () => {
		const { counter } = fixture();
		for (let i = 0; i < 3; i++) expect(check(counter, "u1").allowed).toBe(true);
		expect(check(counter, "u1").allowed).toBe(false);
		expect(check(counter, "u2").allowed).toBe(true);
	});

	test("reports the first refusal of a window once", () => {
		const { counter } = fixture(1);
		check(counter, "u1");
		expect(check(counter, "u1").firstRefusal).toBe(true);
		expect(check(counter, "u1").firstRefusal).toBe(false);
	});

	test("says how long until the window ends", () => {
		const { counter, advance } = fixture(1);
		check(counter, "u1");
		advance(15_500);
		expect(check(counter, "u1").retryAfterSeconds).toBe(45);
		advance(44_000);
		expect(check(counter, "u1").retryAfterSeconds).toBe(1);
	});

	test("a new window starts afresh", () => {
		const { counter, advance } = fixture(1);
		check(counter, "u1");
		expect(check(counter, "u1").allowed).toBe(false);
		advance(60_000);
		expect(check(counter, "u1")).toEqual({
			allowed: true,
			firstRefusal: false,
			retryAfterSeconds: 0,
		});
	});

	test("drops the windows of keys that have gone quiet, so memory stays bounded", () => {
		const { counter, advance } = fixture();
		for (let i = 0; i < 1000; i++) check(counter, `u${i}`);
		expect(counter.size()).toBe(1000);
		advance(60_000);
		check(counter, "fresh");
		expect(counter.size()).toBe(1);
	});

	test("a preview page of 2,000 assets fits one window; a runaway loop does not", () => {
		const { counter } = fixture(2000, 10_000);
		for (let i = 0; i < 2000; i++) expect(check(counter, "s").allowed).toBe(true);
		expect(check(counter, "s").allowed).toBe(false);
	});
});

describe("addressKey (SPEC.md section 24.13)", () => {
	test("keeps an IPv4 address, also when IPv6-mapped", () => {
		expect(addressKey("198.51.100.7")).toBe("198.51.100.7");
		expect(addressKey("::ffff:198.51.100.7")).toBe("198.51.100.7");
	});

	test("reduces every IPv6 spelling to its /64", () => {
		const key = "2001:db8:0:12::/64";
		expect(addressKey("2001:db8:0:12::1")).toBe(key);
		expect(addressKey("2001:0DB8:0000:0012:ffff:1:2:3")).toBe(key);
		expect(addressKey("2001:db8::12:0:0:0:1")).toBe(key);
		expect(addressKey("2001:db8:0:13::1")).not.toBe(key);
		expect(addressKey("::1")).toBe("0:0:0:0::/64");
	});
});

describe("the anonymous request limit (SPEC.md section 24.13)", () => {
	test("counts exactly the routes that need no session", () => {
		expect([...ANONYMOUS_ROUTES].sort()).toEqual(
			[
				"GET /health",
				"GET /auth/login",
				"HEAD /auth/login",
				"GET /auth/callback",
				"HEAD /auth/callback",
				"POST /auth/logout",
				"POST /auth/password-reset",
				"POST /auth/password-reset/complete",
				"GET /edge/signin-throttle",
				"HEAD /edge/signin-throttle",
				"POST /dex/auth/*",
				"GET /.well-known/portikus-preflight/:nonce",
				"HEAD /.well-known/portikus-preflight/:nonce",
				"GET /lti/login",
				"HEAD /lti/login",
				"POST /lti/login",
				"POST /lti/launch",
				"POST /lti/deep-link",
				"GET /lti/jwks",
				"HEAD /lti/jwks",
				"GET /__portikus/bootstrap",
				"HEAD /__portikus/bootstrap",
				"GET /__portikus/reset",
				"HEAD /__portikus/reset",
				"GET /__portikus/clear-cookies",
				"HEAD /__portikus/clear-cookies",
			].sort(),
		);
	});

	function fixture(limit = 3) {
		const config = testConfig("http://issuer.invalid", {
			ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: limit,
		});
		const app = Fastify({ trustProxy: "127.0.0.1" });
		registerAnonymousLimit(app, config);
		const throttle = registerSigninThrottle(app, {
			db: {} as Kysely<Database>,
			config,
			logger: collectingLogger("debug").logger,
		});
		app.get("/auth/login", async () => "ok");
		app.get("/lti/jwks", async () => "ok");
		app.get("/auth/me", async () => "ok");
		return { app, throttle };
	}

	test("refuses one address past the limit with 429 RATE_LIMITED and retry-after", async () => {
		const { app } = fixture();
		for (let i = 0; i < 3; i += 1) {
			const ok = await app.inject({ url: "/lti/jwks", remoteAddress: "203.0.113.1" });
			expect(ok.statusCode).toBe(200);
		}
		const refused = await app.inject({
			url: "/lti/jwks",
			remoteAddress: "203.0.113.1",
		});
		expect(refused.statusCode).toBe(429);
		expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
		expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
		const other = await app.inject({ url: "/lti/jwks", remoteAddress: "203.0.113.2" });
		expect(other.statusCode).toBe(200);
	});

	test("counts an IPv6 /64 as one address", async () => {
		const { app } = fixture(1);
		await app.inject({ url: "/lti/jwks", remoteAddress: "2001:db8:1:2::a" });
		const refused = await app.inject({
			url: "/lti/jwks",
			remoteAddress: "2001:db8:1:2:ffff::b",
		});
		expect(refused.statusCode).toBe(429);
	});

	test("leaves routes that need a session alone", async () => {
		const { app } = fixture(1);
		for (let i = 0; i < 5; i += 1) {
			const res = await app.inject({ url: "/auth/me", remoteAddress: "203.0.113.1" });
			expect(res.statusCode).toBe(200);
		}
	});

	test("a refused request makes no sign-in count", async () => {
		const { app, throttle } = fixture(2);
		const checkStart = vi.spyOn(throttle, "checkStart");
		for (let i = 0; i < 2; i += 1) {
			await app.inject({ url: "/auth/login", remoteAddress: "203.0.113.1" });
		}
		expect(checkStart).toHaveBeenCalledTimes(2);
		const refused = await app.inject({
			url: "/auth/login",
			remoteAddress: "203.0.113.1",
		});
		expect(refused.statusCode).toBe(429);
		expect(checkStart).toHaveBeenCalledTimes(2);
	});
});

describe("recent made-up cookies per address (SPEC.md section 24.13)", () => {
	test("remembers a miss for one window, for that address only", () => {
		let at = 0;
		const misses = createRecentMisses(() => at);
		misses.add("203.0.113.1", "guess");
		expect(misses.has("203.0.113.1", "guess")).toBe(true);
		expect(misses.has("203.0.113.2", "guess")).toBe(false);
		expect(misses.has("203.0.113.1", "other")).toBe(false);
		at = RECENT_MISS_MS;
		expect(misses.has("203.0.113.1", "guess")).toBe(false);
	});

	test("stays bounded under a flood of distinct cookies and addresses", () => {
		const misses = createRecentMisses(() => 0);
		for (let i = 0; i < RECENT_MISSES_PER_ADDRESS * 10; i += 1) {
			misses.add("203.0.113.1", `guess-${i}`);
		}
		const last = `guess-${RECENT_MISSES_PER_ADDRESS * 10 - 1}`;
		expect(misses.has("203.0.113.1", last)).toBe(true);
		expect(misses.has("203.0.113.1", "guess-0")).toBe(false);

		for (let a = 0; a < RECENT_MISS_ADDRESSES * 2; a += 1) {
			for (let i = 0; i < RECENT_MISSES_PER_ADDRESS * 2; i += 1) {
				misses.add(`address-${a}`, `guess-${i}`);
			}
		}
		expect(misses.has("address-0", "guess-0")).toBe(false);
		expect(misses.has(`address-${RECENT_MISS_ADDRESSES * 2 - 1}`, "guess-31")).toBe(
			true,
		);
		expect(misses.has("203.0.113.1", last)).toBe(false);
	});

	test("holds a hash, never the cookie itself", () => {
		const token = "a-cookie-value-that-must-not-be-held";
		const store = new Map<string, Map<string, number>>();
		const misses = createRecentMisses(() => 0, store);
		misses.add("203.0.113.1", token);
		const keys = [...(store.get("203.0.113.1")?.keys() ?? [])];
		expect(keys).toEqual([missKey(token)]);
		expect(missKey(token)).not.toContain(token);
		expect(misses.has("203.0.113.1", token)).toBe(true);
	});
});

dbDescribe("made-up session cookies (SPEC.md section 24.13)", () => {
	let testDb: TestDb;

	beforeAll(async () => {
		testDb = await createTestDb();
	});

	afterAll(async () => {
		await testDb.close();
	});

	test("count against the address's anonymous limit; a real session there is unaffected", async () => {
		const app = buildTestServer(testDb.db, "http://issuer.invalid", {
			ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: 3,
		});
		await app.ready();
		try {
			const guess = () =>
				app.inject({
					url: "/auth/me",
					remoteAddress: "203.0.113.40",
					headers: {
						cookie: `portikus_session=${randomBytes(32).toString("base64url")}`,
					},
				});
			for (let i = 0; i < 3; i += 1) expect((await guess()).statusCode).toBe(401);
			const refused = await guess();
			expect(refused.statusCode).toBe(429);
			expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });

			const userId = await insertTestUser(testDb.db);
			const session = await createSession(testDb.db, userId, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			const real = await app.inject({
				url: "/auth/me",
				remoteAddress: "203.0.113.40",
				headers: { cookie: `portikus_session=${session.token}` },
			});
			expect(real.statusCode).toBe(200);
		} finally {
			await app.close();
		}
	});
	test("a cookie replaced moments ago by a new session ID is not counted and not deleted", async () => {
		const app = buildTestServer(testDb.db, "http://issuer.invalid", {
			ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: 3,
		});
		await app.ready();
		try {
			const userId = await insertTestUser(testDb.db);
			const { token: old } = await createSession(testDb.db, userId, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			const reply = { setCookie: () => reply } as unknown as FastifyReply;
			const auth = { publicUrl: PUBLIC_URL, sessionTtlSeconds: 3600 } as AuthOptions;
			const request = { sessionToken: old } as FastifyRequest;
			expect(await rotateSession(testDb.db, auth, request, reply)).toBe(true);

			// Requests the browser sent before the new cookie arrived.
			for (let i = 0; i < 5; i += 1) {
				const late = await app.inject({
					url: "/auth/me",
					remoteAddress: "203.0.113.41",
					headers: { cookie: `portikus_session=${old}` },
				});
				expect(late.statusCode).toBe(401);
				expect(late.headers["set-cookie"]).toBeUndefined();
			}
			const fresh = await app.inject({
				url: "/auth/me",
				remoteAddress: "203.0.113.41",
				headers: { cookie: `portikus_session=${request.sessionToken}` },
			});
			expect(fresh.statusCode).toBe(200);
		} finally {
			await app.close();
		}
	});
});

dbDescribe("a repeated made-up cookie past the limit (SPEC.md section 24.13)", () => {
	let testDb: TestDb;

	beforeAll(async () => {
		testDb = await createTestDb();
	});

	afterAll(async () => {
		await testDb.close();
	});

	function sessionQueries() {
		const spy = vi.spyOn(testDb.db, "selectFrom");
		return {
			count: () => spy.mock.calls.filter(([table]) => table === "sessions").length,
			restore: () => spy.mockRestore(),
		};
	}

	test("is refused before any query once the address is over the limit", async () => {
		const { logger, lines } = collectingLogger("debug");
		const app = buildTestServer(
			testDb.db,
			"http://issuer.invalid",
			{ ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: 3 },
			logger,
		);
		await app.ready();
		const queries = sessionQueries();
		try {
			const token = randomBytes(32).toString("base64url");
			const send = (cookie: string) =>
				app.inject({
					url: "/auth/me",
					remoteAddress: "203.0.113.50",
					headers: { cookie: `portikus_session=${cookie}` },
				});
			// Under the limit nothing changes: every repeat is still looked up.
			for (let i = 0; i < 3; i += 1) expect((await send(token)).statusCode).toBe(401);
			expect(queries.count()).toBe(3);

			for (let i = 0; i < 5; i += 1) expect((await send(token)).statusCode).toBe(429);
			expect(queries.count()).toBe(3);

			// A cookie this address never missed with is still looked up.
			expect((await send(randomBytes(32).toString("base64url"))).statusCode).toBe(429);
			expect(queries.count()).toBe(4);

			expect(JSON.stringify(lines)).not.toContain(token);
		} finally {
			queries.restore();
			await app.close();
		}
	});

	test("never refuses a real session on an address over the limit", async () => {
		const app = buildTestServer(testDb.db, "http://issuer.invalid", {
			ANONYMOUS_REQUEST_LIMIT_PER_MINUTE: 2,
		});
		await app.ready();
		try {
			const userId = await insertTestUser(testDb.db);
			const session = await createSession(testDb.db, userId, 3600, {
				method: "oidc",
				courseUserId: null,
			});
			const send = (cookie: string) =>
				app.inject({
					url: "/auth/me",
					remoteAddress: "203.0.113.51",
					headers: { cookie: `portikus_session=${cookie}` },
				});
			const guess = randomBytes(32).toString("base64url");
			for (let i = 0; i < 4; i += 1) await send(guess);
			for (let i = 0; i < 3; i += 1)
				expect((await send(session.token)).statusCode).toBe(200);
		} finally {
			await app.close();
		}
	});
});

describe("the per-key limit (SPEC.md section 24.13)", () => {
	test("warns once per window, naming the key and calling it per-key, and answers 429", async () => {
		const warn = vi.fn();
		const send = vi.fn();
		const reply = {
			status: vi.fn().mockReturnThis(),
			header: vi.fn().mockReturnThis(),
			send,
		};
		const request = { apiKey: { id: "key-1" }, log: { warn } };
		const limit = apiKeyLimit(() => 1_000_000);
		// biome-ignore lint/suspicious/noExplicitAny: a bare request and reply are all the limit reads.
		const run = () => limit(request as any, reply as any);
		for (let i = 0; i < API_KEY_REQUESTS_PER_MINUTE; i++)
			expect(await run()).toBe(true);
		expect(await run()).toBe(false);
		expect(await run()).toBe(false);
		expect(reply.status).toHaveBeenCalledWith(429);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			{ apiKeyId: "key-1", scope: "api-key" },
			"per-key rate limit reached",
		);
	});
});
