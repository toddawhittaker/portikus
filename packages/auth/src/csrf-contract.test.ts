import { API_KEY_PREFIX } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import Fastify, { type FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { authPlugin } from "./plugin.js";
import type { AuthOptions } from "./types.js";

/**
 * The CSRF contract for cookie-authenticated writes (SPEC.md sections 5.3
 * and 24.3, BROWSER-HANDLING.md sections 9.1 and 16.1). The browser's Fetch
 * Metadata decides when it is present, `Origin` decides only when it is
 * absent, and there is no token. Requests go through the real auth plugin,
 * so the answers are what a client sees.
 *
 * No request here carries a session, so a request that passes the check
 * ends at 401, and one the check refuses ends at 403 "origin not allowed".
 */

const ORIGIN = "https://portikus.example.edu";
const PREVIEW = "https://tw7-5173.preview.portikus.example.edu";

const opts: AuthOptions = {
	publicUrl: ORIGIN,
	issuerUrl: "https://idp.example.edu",
	clientId: "portikus",
	clientSecret: "secret",
	scopes: "openid profile email",
	groupsClaim: "groups",
	studentGroup: "portikus-students",
	adminGroup: "portikus-administrators",
	instructorGroup: "portikus-instructors",
	cookieSecret: "cookie-secret",
	sessionTtlSeconds: 43200,
};

const WRITES = ["POST", "PUT", "PATCH", "DELETE"] as const;
type Write = (typeof WRITES)[number];

/** What the plugin answers a request the check let through, when nobody is signed in. */
const PASSED = 401;
const REFUSED = 403;

let app: FastifyInstance;

beforeAll(async () => {
	app = Fastify();
	await app.register(authPlugin, {
		db: {} as Kysely<Database>,
		auth: opts,
		// A request with a key ends here, before any lookup, so no database is needed.
		apiKeys: {
			authorize: async () => true,
			beforeLookup: async (_request, reply) => {
				await reply.code(209).send({ reachedKeyStage: true });
				return false;
			},
		},
	});
	for (const url of [
		"/things",
		"/lti/login",
		"/lti/launch",
		"/lti/deep-link",
		"/auth/logout",
	]) {
		app.route({ method: [...WRITES, "GET"], url, handler: async () => "ok" });
	}
	app.post("/dex/auth/*", async () => "ok");
	app.get("/socket", async () => "ok");
	await app.ready();
});

afterAll(async () => {
	await app.close();
});

async function write(
	method: Write,
	headers: Record<string, string>,
	url = "/things",
): Promise<number> {
	return (await app.inject({ method, url, headers })).statusCode;
}

describe("a write with browser Fetch Metadata", () => {
	describe.each(WRITES)("%s", (method) => {
		test.each([
			["same-origin", { "sec-fetch-site": "same-origin" }],
			["a user-initiated request", { "sec-fetch-site": "none" }],
			[
				"same-origin with our exact Origin",
				{ "sec-fetch-site": "same-origin", origin: ORIGIN },
			],
		])("is allowed when it is %s", async (_name, headers) => {
			expect(await write(method, headers)).toBe(PASSED);
		});

		test.each([
			["cross-site", { "sec-fetch-site": "cross-site" }],
			[
				"cross-site from another site's Origin",
				{ "sec-fetch-site": "cross-site", origin: "https://evil.example.com" },
			],
			// Fetch Metadata always wins: a claim of our Origin does not rescue it.
			[
				"cross-site claiming our exact Origin",
				{ "sec-fetch-site": "cross-site", origin: ORIGIN },
			],
			["same-site with no Origin", { "sec-fetch-site": "same-site" }],
			// A sibling preview host is the same site as the app but never the same origin.
			["a sibling preview request", { "sec-fetch-site": "same-site", origin: PREVIEW }],
			[
				"same-site claiming our exact Origin",
				{ "sec-fetch-site": "same-site", origin: ORIGIN },
			],
		])("is refused when it is %s", async (_name, headers) => {
			expect(await write(method, headers)).toBe(REFUSED);
		});

		test("Fetch Metadata decides alone: a foreign Origin beside same-origin does not change it", async () => {
			// A browser never sends this pair; the contract is that Origin is not read here.
			expect(
				await write(method, { "sec-fetch-site": "same-origin", origin: PREVIEW }),
			).toBe(PASSED);
		});
	});
});

describe("a write with no Fetch Metadata", () => {
	describe.each(WRITES)("%s", (method) => {
		test("is allowed with exactly our Origin", async () => {
			expect(await write(method, { origin: ORIGIN })).toBe(PASSED);
		});

		test.each([
			["no Origin", {}],
			["a preview Origin", { origin: PREVIEW }],
			["another site's Origin", { origin: "https://evil.example.com" }],
			["the opaque Origin `null`", { origin: "null" }],
			["our host over http", { origin: "http://portikus.example.edu" }],
			["our host on another port", { origin: "https://portikus.example.edu:8443" }],
			[
				"our name as a prefix of another host",
				{ origin: `${ORIGIN}.evil.example.com` },
			],
			["a trailing slash", { origin: `${ORIGIN}/` }],
		])("is refused with %s", async (_name, headers) => {
			expect(await write(method, headers)).toBe(REFUSED);
		});
	});
});

describe("there is no token", () => {
	test.each(WRITES)(
		"a %s with an X-CSRF-Token header and no browser proof is refused",
		async (method) => {
			expect(await write(method, { "x-csrf-token": "anything" })).toBe(REFUSED);
		},
	);

	test.each(WRITES)(
		"a %s needs no token when the browser proves the origin",
		async (method) => {
			expect(await write(method, { "sec-fetch-site": "same-origin" })).toBe(PASSED);
			expect(await write(method, { origin: ORIGIN })).toBe(PASSED);
		},
	);
});

describe("the refusal names no secret", () => {
	test("it is a plain 403 with the same body for every refused write", async () => {
		const bodies = new Set<string>();
		for (const headers of [
			{ "sec-fetch-site": "cross-site" },
			{ origin: PREVIEW },
			{},
		]) {
			const res = await app.inject({ method: "POST", url: "/things", headers });
			expect(res.statusCode).toBe(REFUSED);
			bodies.add(res.body);
		}
		expect([...bodies]).toEqual([
			JSON.stringify({ code: "FORBIDDEN", message: "origin not allowed" }),
		]);
	});
});

describe("the protocol exceptions", () => {
	const KEY = { authorization: `Bearer ${API_KEY_PREFIX}abcdefghijklmnop` };
	const FOREIGN = {
		"sec-fetch-site": "cross-site",
		origin: "https://evil.example.com",
	};

	test.each(WRITES)("a %s with an API key skips the browser check", async (method) => {
		const res = await app.inject({
			method,
			url: "/things",
			headers: { ...KEY, ...FOREIGN },
		});
		expect(res.statusCode).toBe(209);
		expect(res.json()).toEqual({ reachedKeyStage: true });
	});

	test("a key request is answered as a key request even with a cookie beside it", async () => {
		const res = await app.inject({
			method: "POST",
			url: "/things",
			headers: { ...KEY, ...FOREIGN, cookie: "__Host-portikus_session=whatever" },
		});
		expect(res.statusCode).toBe(209);
	});

	test("a header that is not an API key does not skip the check", async () => {
		for (const authorization of [
			"Bearer something-else",
			"Basic abc",
			`Bearer${API_KEY_PREFIX}x`,
		]) {
			expect(await write("POST", { ...FOREIGN, authorization })).toBe(REFUSED);
		}
	});

	test.each(["/lti/login", "/lti/launch"])(
		"the LMS may post cross-site to %s: its own token, state and nonce guard it",
		async (url) => {
			expect(await write("POST", FOREIGN, url)).toBe(200);
		},
	);

	test.each(["PUT", "PATCH", "DELETE"] as const)(
		"the LTI exemption is for POST alone (%s /lti/launch)",
		async (method) => {
			expect(await write(method, FOREIGN, "/lti/launch")).toBe(REFUSED);
		},
	);

	test.each([
		["POST /lti/deep-link", "/lti/deep-link"],
		["POST /auth/logout", "/auth/logout"],
		["POST /dex/auth/password", "/dex/auth/password"],
	])("%s needs no session but is still checked", async (_name, url) => {
		expect(await write("POST", FOREIGN, url)).toBe(REFUSED);
		expect(await write("POST", { "sec-fetch-site": "same-origin" }, url)).toBe(200);
	});

	test.each(["GET", "HEAD"] as const)(
		"a %s changes nothing, so it is not checked",
		async (method) => {
			const res = await app.inject({ method, url: "/things", headers: FOREIGN });
			expect(res.statusCode).toBe(PASSED);
		},
	);
});

describe("a WebSocket upgrade", () => {
	const UPGRADE = { upgrade: "websocket", connection: "Upgrade" };
	const upgrade = async (headers: Record<string, string>): Promise<number> =>
		(
			await app.inject({
				method: "GET",
				url: "/socket",
				headers: { ...UPGRADE, ...headers },
			})
		).statusCode;

	test("is allowed with exactly our Origin", async () => {
		expect(await upgrade({ origin: ORIGIN })).toBe(PASSED);
	});

	// An upgrade is a GET, and a cross-site page can open one, so Fetch
	// Metadata is never enough here: the Origin must be ours.
	test.each([
		["no Origin", {}],
		["same-origin Fetch Metadata and no Origin", { "sec-fetch-site": "same-origin" }],
		["a user-initiated request and no Origin", { "sec-fetch-site": "none" }],
		["a preview Origin", { origin: PREVIEW }],
		[
			"a preview Origin beside same-origin Fetch Metadata",
			{ origin: PREVIEW, "sec-fetch-site": "same-origin" },
		],
		["another site's Origin", { origin: "https://evil.example.com" }],
	])("is refused with %s", async (_name, headers) => {
		expect(await upgrade(headers)).toBe(REFUSED);
	});

	test("an API key does not open it", async () => {
		const res = await app.inject({
			method: "GET",
			url: "/socket",
			headers: {
				...UPGRADE,
				origin: ORIGIN,
				authorization: `Bearer ${API_KEY_PREFIX}abcdefghijklmnop`,
			},
		});
		expect(res.statusCode).toBe(403);
		expect(res.json().code).toBe("NOT_AVAILABLE_TO_API_KEYS");
	});
});
