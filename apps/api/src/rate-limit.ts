import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import type { ApiConfig } from "@portikus/config";
import type { ApiError } from "@portikus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ROUTE_POLICY } from "./route-policy.js";
import { isReplacedToken } from "./sessions/rotate.js";

/**
 * Fixed-window request counters kept in this process, which the pilot runs
 * one of (ADR 0034 ruling 15). The sign-in throttle, the preview
 * cap and the per-user limits all count with them.
 */

interface Window {
	startedAt: number;
	count: number;
	/** Set once the first refusal in this window has been reported. */
	reported: boolean;
}

export interface Counter {
	/** Count one request and return its window. */
	hit(key: string): Window;
	/** The window as it stands, without counting. */
	peek(key: string): Window;
	/** Whole seconds until this window ends, at least one. */
	retryAfterSeconds(window: Window): number;
	readonly limit: number;
	/** How many keys are held now; old ones are dropped as time passes. */
	size(): number;
}

/** Fixed windows keyed by whatever the caller counts: an address, a user, a session. */
export function createCounter(
	limit: number,
	windowMs: number,
	now: () => number = Date.now,
): Counter {
	const windows = new Map<string, Window>();
	let lastSweep = now();

	function current(key: string): Window {
		const at = now();
		// Drop old windows now and then, so a flood of keys cannot pile up.
		if (at - lastSweep >= windowMs) {
			for (const [k, w] of windows) if (at - w.startedAt >= windowMs) windows.delete(k);
			lastSweep = at;
		}
		let window = windows.get(key);
		if (!window || at - window.startedAt >= windowMs) {
			window = { startedAt: at, count: 0, reported: false };
			windows.set(key, window);
		}
		return window;
	}

	return {
		hit(key) {
			const window = current(key);
			window.count += 1;
			return window;
		},
		peek: current,
		retryAfterSeconds(window) {
			return Math.max(1, Math.ceil((window.startedAt + windowMs - now()) / 1000));
		},
		limit,
		size: () => windows.size,
	};
}

/**
 * The key a per-address limit counts under. One IPv6 /64 is one subscriber,
 * who can use any of its addresses, so it counts as one (SPEC.md section 24.13).
 */
export function addressKey(ip: string): string {
	const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
	if (mapped?.[1] && isIPv4(mapped[1])) return mapped[1];
	if (!isIPv6(ip)) return ip;
	const [head = "", tail = ""] = ip.toLowerCase().split("%")[0]?.split("::") ?? [];
	const headParts = head ? head.split(":") : [];
	const tailParts = tail ? tail.split(":") : [];
	const missing = 8 - headParts.length - tailParts.length;
	const groups = ip.includes("::")
		? [...headParts, ...Array<string>(missing).fill("0"), ...tailParts]
		: headParts;
	const prefix = groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16));
	return `${prefix.join(":")}::/64`;
}

export interface LimitDecision {
	allowed: boolean;
	/** True for the first refusal of this key in its window. */
	firstRefusal: boolean;
	retryAfterSeconds: number;
}

/** Count one request for `key` and say whether it is within the limit. */
export function check(counter: Counter, key: string): LimitDecision {
	const window = counter.hit(key);
	if (window.count <= counter.limit) {
		return { allowed: true, firstRefusal: false, retryAfterSeconds: 0 };
	}
	const firstRefusal = !window.reported;
	window.reported = true;
	return {
		allowed: false,
		firstRefusal,
		retryAfterSeconds: counter.retryAfterSeconds(window),
	};
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * Answer 429 when `id` is over `counter`'s limit and return false; return
 * true to let the request through. One warning per id per window.
 */
async function allowId(
	counter: Counter,
	scope: string,
	id: { userId: string } | { apiKeyId: string },
	request: FastifyRequest,
	reply: FastifyReply,
): Promise<boolean> {
	const decision = check(counter, "userId" in id ? id.userId : id.apiKeyId);
	if (decision.allowed) return true;
	if (decision.firstRefusal) {
		const who = "userId" in id ? "per-user" : "per-key";
		request.log.warn({ ...id, scope }, `${who} rate limit reached`);
	}
	const body: ApiError = {
		code: "RATE_LIMITED",
		message: "Too many requests just now. Try again in a minute.",
	};
	await reply
		.status(429)
		.header("retry-after", String(decision.retryAfterSeconds))
		.send(body);
	return false;
}

export type UserLimit = (
	request: FastifyRequest,
	reply: FastifyReply,
) => Promise<boolean>;

function createUserLimit(scope: string, counter: Counter): UserLimit {
	return async (request, reply) => {
		// Unauthenticated requests are refused by the route itself.
		const userId = request.user?.id;
		if (!userId) return true;
		return allowId(counter, scope, { userId }, request, reply);
	};
}

/** Requests one API key may make in a minute (SPEC.md section 24.13). */
export const API_KEY_REQUESTS_PER_MINUTE = 300;

/** The per-key limit, counted by key so one person's keys do not share it. */
export function apiKeyLimit(now: () => number = Date.now): UserLimit {
	const counter = createCounter(API_KEY_REQUESTS_PER_MINUTE, MINUTE_MS, now);
	return async (request, reply) => {
		const apiKeyId = request.apiKey?.id;
		if (!apiKeyId) return true;
		return allowId(counter, "api-key", { apiKeyId }, request, reply);
	};
}

/**
 * The per-user limit on file and project writes. buildServer
 * makes one and hands it to both the files and projects routes.
 */
export function fileWriteLimit(config: ApiConfig): UserLimit {
	return createUserLimit(
		"file-write",
		createCounter(config.FILE_WRITE_LIMIT_PER_MINUTE, MINUTE_MS),
	);
}

/** Test alerts reach outside services; a handful a minute is plenty for checking a channel. */
export const TEST_ALERTS_PER_MINUTE = 5;

/** The per-user limit on `POST /admin/alerts/test`. */
export function testAlertLimit(): UserLimit {
	return createUserLimit(
		"test-alert",
		createCounter(TEST_ALERTS_PER_MINUTE, MINUTE_MS),
	);
}

/**
 * Each test site alert uses one of the worker's site-wide forwarding slots
 * for the hour and one of the day's explanation attempts, so a few an hour
 * is enough and more could crowd out real alerts.
 */
export const TEST_SITE_ALERTS_PER_HOUR = 3;

/** The per-user limit on `POST /admin/alerts/test-site-alert`. */
export function testSiteAlertLimit(): UserLimit {
	return createUserLimit(
		"test-site-alert",
		createCounter(TEST_SITE_ALERTS_PER_HOUR, HOUR_MS),
	);
}

/** The per-user limit on workspace start, stop and restart. */
export function lifecycleLimit(config: ApiConfig): UserLimit {
	return createUserLimit(
		"workspace-lifecycle",
		createCounter(config.WORKSPACE_LIFECYCLE_LIMIT_PER_MINUTE, MINUTE_MS),
	);
}

/** An instructor opens a socket per terminal and per reconnect; 20 a minute is plenty for a live session. */
export const LIVE_HELP_SOCKETS_PER_MINUTE = 20;

/** The per-user limit on an instructor's live help terminal sockets. */
export function liveHelpSocketLimit(): UserLimit {
	return createUserLimit(
		"live-help-socket",
		createCounter(LIVE_HELP_SOCKETS_PER_MINUTE, MINUTE_MS),
	);
}

/** Routes the anonymous limit leaves to their own throttles; see `ANONYMOUS_ROUTES`. */
const NOT_ANONYMOUS_LIMITED = [" /edge/certificate-ask", " /preview/authorize"];

/**
 * Routes that need no session, as `"<METHOD> <url pattern>"`. The limit
 * cannot read the session, so it matches the public and preview-edge routes
 * of `ROUTE_POLICY` (SPEC.md section 24.13). `/edge/certificate-ask` is left
 * out because Caddy asks it with no client address, and `/preview/authorize`
 * because it has its own count of made-up cookies.
 */
export const ANONYMOUS_ROUTES: ReadonlySet<string> = new Set(
	Object.entries(ROUTE_POLICY)
		.filter(
			([route, { access }]) =>
				(access === "public" || access === "preview-edge") &&
				!NOT_ANONYMOUS_LIMITED.some((left) => route.endsWith(left)),
		)
		.map(([route]) => route),
);

/** The answer the anonymous request limit refuses with. */
const ANONYMOUS_LIMIT_BODY: ApiError = {
	code: "RATE_LIMITED",
	message: "Too many requests from your network just now. Try again in a minute.",
};

/** One minute's requests per address, at the anonymous limit. */
export function createAnonymousCounter(
	config: ApiConfig,
	now: () => number = Date.now,
): Counter {
	return createCounter(config.ANONYMOUS_REQUEST_LIMIT_PER_MINUTE, MINUTE_MS, now);
}

function isAnonymousRoute(request: FastifyRequest): boolean {
	return ANONYMOUS_ROUTES.has(`${request.method} ${request.routeOptions.url ?? ""}`);
}

/** How long a made-up cookie stays on its address's list: one limit window. */
export const RECENT_MISS_MS = MINUTE_MS;
/** Most made-up cookies remembered per address; the oldest goes first. */
export const RECENT_MISSES_PER_ADDRESS = 16;
/** Most addresses with remembered cookies; the oldest goes first. */
export const RECENT_MISS_ADDRESSES = 1024;

export interface RecentMisses {
	add(address: string, token: string): void;
	has(address: string, token: string): boolean;
}

/** What is stored in place of a cookie. */
export function missKey(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/**
 * Session cookies that matched no session lately, per address. Only a hash
 * is held, never the cookie itself (STACK.md section 15). A real session's
 * cookie never misses, so it is never on the list.
 */
export function createRecentMisses(
	now: () => number = Date.now,
	byAddress: Map<string, Map<string, number>> = new Map(),
): RecentMisses {
	return {
		add(address, token) {
			let misses = byAddress.get(address);
			if (misses) {
				// Re-insert so this address counts as the newest.
				byAddress.delete(address);
			} else {
				misses = new Map();
				if (byAddress.size >= RECENT_MISS_ADDRESSES) {
					const oldest = byAddress.keys().next().value;
					if (oldest !== undefined) byAddress.delete(oldest);
				}
			}
			byAddress.set(address, misses);
			const hash = missKey(token);
			misses.delete(hash);
			if (misses.size >= RECENT_MISSES_PER_ADDRESS) {
				const oldest = misses.keys().next().value;
				if (oldest !== undefined) misses.delete(oldest);
			}
			misses.set(hash, now() + RECENT_MISS_MS);
		},
		has(address, token) {
			const misses = byAddress.get(address);
			const key = missKey(token);
			const expiresAt = misses?.get(key);
			if (expiresAt === undefined) return false;
			if (expiresAt > now()) return true;
			misses?.delete(key);
			return false;
		},
	};
}

export interface SessionGuard {
	beforeLookup(
		request: FastifyRequest,
		reply: FastifyReply,
		token: string,
	): Promise<boolean>;
	replacedToken(token: string): boolean;
	unknownSession(
		request: FastifyRequest,
		reply: FastifyReply,
		token: string,
	): Promise<boolean>;
}

/**
 * Count every request to an anonymous route per address and answer 429 past
 * the limit. Register it before the sign-in throttle, so a refused request
 * reaches no later count.
 *
 * Returns the checks the auth plugin calls on a session cookie: guessing
 * cookies is anonymous work too (SPEC.md section 24.13). A cookie that
 * matches no session counts against the address, unless the server
 * replaced it lately with a new session ID. Once the address is over
 * the limit, a cookie that already missed lately is refused before any
 * query. Both answer 429 and return false when they refuse.
 */
export function registerAnonymousLimit(
	app: FastifyInstance,
	config: ApiConfig,
	now: () => number = Date.now,
): SessionGuard {
	const counter = createAnonymousCounter(config, now);
	const misses = createRecentMisses(now);

	async function allow(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
		// request.ip is the client Caddy named; trustProxy trusts only loopback.
		const key = addressKey(request.ip);
		const decision = check(counter, key);
		if (decision.allowed) return true;
		if (decision.firstRefusal) {
			request.log.warn({ address: key }, "anonymous request limit reached");
		}
		await reply
			.status(429)
			.header("retry-after", String(decision.retryAfterSeconds))
			.send(ANONYMOUS_LIMIT_BODY);
		return false;
	}

	app.addHook("onRequest", async (request, reply) => {
		if (isAnonymousRoute(request)) await allow(request, reply);
	});
	return {
		async beforeLookup(request, reply, token) {
			const key = addressKey(request.ip);
			if (counter.peek(key).count < counter.limit) return true;
			if (!misses.has(key, token)) return true;
			// An anonymous route was counted above already, so it is refused there.
			return isAnonymousRoute(request) || allow(request, reply);
		},
		replacedToken: isReplacedToken,
		async unknownSession(request, reply, token) {
			misses.add(addressKey(request.ip), token);
			// An anonymous route was counted above already.
			return isAnonymousRoute(request) || allow(request, reply);
		},
	};
}
