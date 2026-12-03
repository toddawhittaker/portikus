import { readdirSync, readFileSync } from "node:fs";
import { DEX_PASSWORD_ROUTE } from "@portikus/auth";
import { createTestDb, hasTestDb, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildTestServer } from "./testing/test-support.js";

/**
 * Caddy passes the API only the paths it names, so a route Caddy does not
 * name is unreachable in production, and a route only Caddy itself may call
 * must never be named: the API knows Caddy only by its loopback peer, which
 * every proxied request also has (SPEC.md sections 24.7 and 24.10). The
 * Vite dev proxy in apps/web/vite.config.ts keeps its own list and is not
 * checked here.
 */

const skip = !hasTestDb();

/** Routes Caddy calls itself; each checks `fromCaddy`. */
const CADDY_ONLY = [
	"/preview/authorize",
	"/edge/certificate-ask",
	"/edge/signin-throttle",
];

/**
 * Every source file that calls `fromCaddy`, with how many times and the
 * route that call guards. A call in a new file, or a further call in one of
 * these, fails the test below until it is listed here, and a route listed
 * here must be on CADDY_ONLY: `fromCaddy` is also true for every request
 * Caddy proxies, so a route guarded by it alone, under a path Caddy passes
 * on, is open to the Internet. The Dex password relay is the one caller
 * Caddy is meant to reach.
 */
const FROM_CADDY_CALLERS: Record<string, { calls: number; route: string }> = {
	"certificate/edge.ts": { calls: 1, route: "/edge/certificate-ask" },
	"routes/preview-edge.ts": { calls: 1, route: "/preview/authorize" },
	"signin-throttle.ts": { calls: 1, route: "/edge/signin-throttle" },
	"dex-password-relay.ts": { calls: 1, route: DEX_PASSWORD_ROUTE },
};
const PASSED_ON_BY_CADDY = [DEX_PASSWORD_ROUTE];

/** The `fromCaddy(` calls in each API source file, comments and tests left out. */
function fromCaddyCalls(): Record<string, number> {
	const root = new URL(".", import.meta.url);
	const found: Record<string, number> = {};
	for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file === "loopback.ts") {
			continue;
		}
		const code = readFileSync(new URL(file, root), "utf8")
			.split("\n")
			.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
			.join("\n");
		const calls = (code.match(/\bfromCaddy\(/g) ?? []).length;
		if (calls > 0) found[file] = calls;
	}
	return found;
}

const CADDYFILE = readFileSync(
	new URL("../../../infra/ansible/roles/caddy/templates/Caddyfile.j2", import.meta.url),
	"utf8",
);
/** A `reverse_proxy` line to the API, with the matcher it may name. */
const API_PROXY =
	/^\s*reverse_proxy (?:(@\S+) )?127\.0\.0\.1:\{\{ portikus_api_port \}\}/;

/** The path patterns of every named matcher, from `@name path ...` or a `path` line in its block. */
function namedMatchers(lines: string[]): Map<string, string[]> {
	const matchers = new Map<string, string[]>();
	let inBlock: string | undefined;
	for (const line of lines) {
		const single = /^\s*@(\S+) path (.+)$/.exec(line);
		if (single?.[1] && single[2])
			matchers.set(single[1], single[2].trim().split(/\s+/));
		const block = /^\s*@(\S+) \{$/.exec(line);
		if (block?.[1]) inBlock = block[1];
		else if (inBlock && /^\s*\}$/.test(line)) inBlock = undefined;
		const path = /^\s*path (.+)$/.exec(line);
		if (inBlock && path?.[1] && !matchers.has(inBlock)) {
			matchers.set(inBlock, path[1].trim().split(/\s+/));
		}
	}
	return matchers;
}

/** The path patterns of every `handle` block that proxies to the API, on any site. */
function caddyApiPaths(): string[] {
	const lines = CADDYFILE.split("\n");
	const matchers = namedMatchers(lines);
	const resolve = (target: string) =>
		target.startsWith("@") ? (matchers.get(target.slice(1)) ?? []) : [target];
	const paths: string[] = [];
	for (const [start, line] of lines.entries()) {
		const handle = /^\s*handle (\S+) \{$/.exec(line);
		if (!handle?.[1]) continue;
		let depth = 0;
		for (let i = start; i < lines.length; i++) {
			const text = lines[i] ?? "";
			const proxy = API_PROXY.exec(text);
			if (i > start && proxy) {
				paths.push(...resolve(proxy[1] ?? handle[1]));
			}
			depth += (text.match(/\{/g) ?? []).length - (text.match(/\}/g) ?? []).length;
			if (depth === 0) break;
		}
	}
	return paths;
}

/**
 * Caddy's path match, case-insensitive: a trailing `*` matches any rest,
 * another `*` one segment's worth.
 */
function caddyMatches(pattern: string, path: string): boolean {
	const body = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join("[^/]*")
		.replace(/\[\^\/\]\*$/, ".*");
	return new RegExp(`^${body}$`, "i").test(path);
}

/** A request path the route answers: each parameter or wildcard becomes one segment. */
function samplePath(url: string): string {
	return url
		.split("/")
		.map((segment) => (segment.startsWith(":") || segment === "*" ? "p" : segment))
		.join("/");
}

/**
 * Caddy's pattern sends the route some request: the route's sample path
 * matches, or the route ends in a wildcard under which the pattern sits.
 */
function reaches(pattern: string, url: string): boolean {
	if (caddyMatches(pattern, samplePath(url))) return true;
	return (
		url.endsWith("/*") &&
		pattern.toLowerCase().startsWith(url.slice(0, -1).toLowerCase())
	);
}

let testDb: TestDb;
let app: FastifyInstance;
let routes: string[];

beforeAll(async () => {
	if (skip) return;
	testDb = await createTestDb();
	app = buildTestServer(testDb.db, "http://127.0.0.1:9/issuer");
	const seen = new Set<string>();
	app.addHook("onRoute", (route) => {
		seen.add(route.url);
	});
	await app.ready();
	routes = [...seen].sort();
});

afterAll(async () => {
	if (skip) return;
	await app.close();
	await testDb.close();
});

test("the matcher reads Caddy's patterns the way Caddy does", () => {
	expect(caddyMatches("/admin*", "/administrators")).toBe(true);
	expect(caddyMatches("/auth/*", "/AUTH/login")).toBe(true);
	expect(caddyMatches("/auth/*", "/auth")).toBe(false);
	expect(caddyMatches("/a/*/socket", "/a/p/socket")).toBe(true);
	expect(caddyMatches("/a/*/socket", "/a/p/q/socket")).toBe(false);
	expect(caddyMatches("/health", "/health/x")).toBe(false);
	expect(samplePath("/workspaces/:id/files/*")).toBe("/workspaces/p/files/p");
	expect(reaches("/dex/auth/local/login*", "/dex/auth/*")).toBe(true);
	expect(reaches("/dex/*", "/auth/*")).toBe(false);
});

test("Caddy's API paths were found on both sites", () => {
	const paths = caddyApiPaths();
	for (const known of [
		"/workspaces*",
		"/health",
		"/__portikus/bootstrap",
		"/dex/auth/local/login*",
	]) {
		expect(paths).toContain(known);
	}
});

test.skipIf(skip)(
	"every API route is one Caddy passes on, or one only Caddy calls",
	() => {
		const paths = caddyApiPaths();
		const unreached = routes.filter(
			(url) =>
				!CADDY_ONLY.includes(url) && !paths.some((pattern) => reaches(pattern, url)),
		);
		expect(unreached).toEqual([]);
	},
);

test.skipIf(skip)(
	"Caddy passes on no route that only Caddy calls, and refuses each",
	() => {
		const paths = caddyApiPaths();
		const deny = namedMatchers(CADDYFILE.split("\n")).get("edge_only") ?? [];
		for (const url of CADDY_ONLY) {
			expect(routes).toContain(url);
			expect(paths.filter((pattern) => caddyMatches(pattern, url))).toEqual([]);
			expect(deny.some((pattern) => caddyMatches(pattern, url))).toBe(true);
		}
	},
);

test("every route guarded by fromCaddy is one only Caddy calls, bar the Dex relay", () => {
	const callers = Object.fromEntries(
		Object.entries(FROM_CADDY_CALLERS).map(([file, { calls }]) => [file, calls]),
	);
	expect(
		fromCaddyCalls(),
		"a route guarded by fromCaddy must be listed in FROM_CADDY_CALLERS and CADDY_ONLY, and named in the Caddyfile's edge_only matcher",
	).toEqual(callers);
	const unlisted = Object.values(FROM_CADDY_CALLERS)
		.map(({ route }) => route)
		.filter(
			(route) => !CADDY_ONLY.includes(route) && !PASSED_ON_BY_CADDY.includes(route),
		);
	expect(unlisted).toEqual([]);
	expect([...CADDY_ONLY].sort()).toEqual(
		Object.values(FROM_CADDY_CALLERS)
			.map(({ route }) => route)
			.filter((route) => !PASSED_ON_BY_CADDY.includes(route))
			.sort(),
	);
});
