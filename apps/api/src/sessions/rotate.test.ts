import { type AuthOptions, hashSessionToken } from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type OpenSocket,
	openWorkspaceSocket,
} from "@portikus/auth/testing";
import { dbDescribe } from "@portikus/db/testing";
import type { FastifyReply, FastifyRequest } from "fastify";
import { expect, test, vi } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";
import {
	currentToken,
	isReplacedToken,
	rotateSession,
	stableSessionKey,
	whenReplaced,
} from "./rotate.js";

/**
 * A new session ID in place (SPEC.md section 5.3): the old token stops
 * working for requests and new sockets, while sockets already open follow
 * the session and still end with it.
 */

const world = useApiWorld();
const COOKIE = "portikus_session";
const auth = { publicUrl: PUBLIC_URL, sessionTtlSeconds: 3600 } as AuthOptions;

function tokenOf(jar: CookieJar): string {
	const token = jar.get(COOKIE);
	if (!token) throw new Error("the jar holds no session");
	return token;
}

/** Give the jar's session a new ID, as a gate or step-up does, and keep the new cookie. */
async function rotate(jar: CookieJar): Promise<string> {
	const request = { sessionToken: tokenOf(jar) } as FastifyRequest;
	const set: string[] = [];
	const reply = {
		setCookie(name: string, value: string) {
			set.push(`${name}=${value}`);
			return reply;
		},
	} as unknown as FastifyReply;
	expect(await rotateSession(world.db, auth, request, reply)).toBe(true);
	jar.capture(set);
	expect(request.sessionToken).toBe(tokenOf(jar));
	return tokenOf(jar);
}

function me(token: string) {
	return world.app.inject({
		method: "GET",
		url: "/auth/me",
		headers: { cookie: `${COOKIE}=${token}` },
	});
}

function nextClose(socket: OpenSocket): Promise<number> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("no close")), 5000);
		socket.ws.addEventListener(
			"close",
			(event) => {
				clearTimeout(timer);
				resolve(event.code);
			},
			{ once: true },
		);
	});
}

async function signedIn(): Promise<CookieJar> {
	const jar = new CookieJar();
	await loginAs(world.app, "alice", jar);
	return jar;
}

dbDescribe("a new session ID", () => {
	test("the old token finds nothing and the new one finds the same account", async () => {
		const jar = await signedIn();
		const old = tokenOf(jar);
		const who = (await me(old)).json().id;
		const next = await rotate(jar);
		expect(next).not.toBe(old);

		const refused = await me(old);
		expect(refused.statusCode).toBe(401);
		const kept = await me(next);
		expect(kept.statusCode).toBe(200);
		expect(kept.json().id).toBe(who);
	});

	test("open sockets follow every new ID; in-memory keys stay on the first", async () => {
		const jar = await signedIn();
		const first = tokenOf(jar);
		const second = await rotate(jar);
		const third = await rotate(jar);
		expect(currentToken(first)).toBe(third);
		expect(currentToken(second)).toBe(third);
		expect(currentToken(third)).toBe(third);
		expect(stableSessionKey(hashSessionToken(third))).toBe(hashSessionToken(first));
		expect(stableSessionKey("never-rotated")).toBe("never-rotated");
	});

	test("what waits on a token runs once when it is replaced, and at once if it already was", async () => {
		const jar = await signedIn();
		const first = tokenOf(jar);
		const ran: string[] = [];
		whenReplaced(first, () => ran.push("waiting"));
		const cancel = whenReplaced(first, () => ran.push("cancelled"));
		cancel();
		expect(isReplacedToken(first)).toBe(false);
		const second = await rotate(jar);
		expect(ran).toEqual(["waiting"]);
		expect(isReplacedToken(first)).toBe(true);
		expect(isReplacedToken(second)).toBe(false);
		whenReplaced(first, () => ran.push("late"));
		expect(ran).toEqual(["waiting", "late"]);
		await rotate(jar);
		expect(ran).toEqual(["waiting", "late"]);
	});

	test("a replaced token is forgotten 30 minutes after it was last followed", async () => {
		const jar = await signedIn();
		const first = tokenOf(jar);
		const start = Date.now();
		vi.useFakeTimers({ now: start, toFake: ["Date"] });
		try {
			const second = await rotate(jar);
			vi.setSystemTime(start + 29 * 60_000);
			expect(currentToken(first)).toBe(second);
			vi.setSystemTime(start + 58 * 60_000);
			expect(currentToken(first)).toBe(second);
			expect(stableSessionKey(hashSessionToken(second))).toBe(hashSessionToken(first));
			vi.setSystemTime(start + 89 * 60_000);
			expect(isReplacedToken(first)).toBe(false);
			expect(currentToken(first)).toBe(first);
			expect(stableSessionKey(hashSessionToken(second))).toBe(hashSessionToken(second));
		} finally {
			vi.useRealTimers();
		}
	});

	test("a replaced token is forgotten when its session reaches its absolute end", async () => {
		const jar = await signedIn();
		const first = tokenOf(jar);
		const start = Date.now();
		vi.useFakeTimers({ now: start, toFake: ["Date"] });
		try {
			await rotate(jar);
			const ends = await world.db
				.selectFrom("sessions")
				.select("expires_at")
				.executeTakeFirstOrThrow();
			vi.setSystemTime(new Date(ends.expires_at).getTime() + 1);
			expect(isReplacedToken(first)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a session that is gone is not replaced", async () => {
		const jar = await signedIn();
		await world.db.deleteFrom("sessions").execute();
		const request = { sessionToken: tokenOf(jar) } as FastifyRequest;
		const reply = {} as FastifyReply;
		expect(await rotateSession(world.db, auth, request, reply)).toBe(false);
		expect(
			await rotateSession(
				world.db,
				auth,
				{ sessionToken: null } as FastifyRequest,
				reply,
			),
		).toBe(false);
	});

	test("signing in again replaces the session the browser had", async () => {
		const jar = await signedIn();
		const old = tokenOf(jar);
		await loginAs(world.app, "alice", jar);
		expect(tokenOf(jar)).not.toBe(old);
		expect((await me(old)).statusCode).toBe(401);
		expect((await me(tokenOf(jar))).statusCode).toBe(200);
		const rows = await world.db.selectFrom("sessions").select("id").execute();
		expect(rows).toEqual([{ id: hashSessionToken(tokenOf(jar)) }]);
	});
});

dbDescribe("an open socket across a new session ID", () => {
	async function openOne(
		jar: CookieJar,
	): Promise<{ socket: OpenSocket; workspaceId: string }> {
		await world.app.listen({ port: 0, host: "127.0.0.1" });
		const workspaceId = (
			await world.app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(jar, PUBLIC_URL),
			})
		).json().id;
		const socket = await openWorkspaceSocket(world.app, workspaceId, jar, PUBLIC_URL);
		await socket.next();
		return { socket, workspaceId };
	}

	test("stays open, refuses a new upgrade on the old cookie, and still ends with the session", async () => {
		const jar = await signedIn();
		const oldJar = new CookieJar();
		oldJar.capture(jar.cookieHeader().split("; "));
		const { socket, workspaceId } = await openOne(jar);
		await rotate(jar);

		// The socket's next session check follows the new ID and counts as
		// activity, so an older last-seen time moving on shows the check ran.
		const backdated = new Date(Date.now() - 5 * 60_000);
		await world.db
			.updateTable("sessions")
			.set({ last_seen_at: backdated.toISOString() })
			.execute();
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
		await vi.waitFor(
			async () => {
				const row = await world.db
					.selectFrom("sessions")
					.select("last_seen_at")
					.executeTakeFirstOrThrow();
				expect(new Date(row.last_seen_at).getTime()).toBeGreaterThan(
					backdated.getTime(),
				);
			},
			{ timeout: 3000 },
		);
		expect(socket.ws.readyState).toBe(WebSocket.OPEN);

		await expect(
			openWorkspaceSocket(world.app, workspaceId, oldJar, PUBLIC_URL),
		).rejects.toEqual({ status: 401 });
		const fresh = await openWorkspaceSocket(world.app, workspaceId, jar, PUBLIC_URL);
		await fresh.close();

		await world.db.deleteFrom("sessions").execute();
		const closed = nextClose(socket);
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
		expect(await closed).toBe(4401);
	});

	test("closes when the browser signs out with the cookie the new ID replaced", async () => {
		const jar = await signedIn();
		const oldJar = new CookieJar();
		oldJar.capture(jar.cookieHeader().split("; "));
		const { socket } = await openOne(jar);
		await rotate(jar);
		const out = await world.app.inject({
			method: "POST",
			url: "/auth/logout",
			headers: csrfHeaders(oldJar, PUBLIC_URL),
		});
		expect(out.statusCode).toBe(303);
		const closed = nextClose(socket);
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
		expect(await closed).toBe(4401);
	});

	test("its session checks count as activity, so the session never goes idle", async () => {
		const jar = await signedIn();
		const { socket } = await openOne(jar);
		const backdated = new Date(Date.now() - 29 * 60_000);
		await world.db
			.updateTable("sessions")
			.set({ last_seen_at: backdated.toISOString() })
			.execute();
		await vi.waitFor(
			async () => {
				const row = await world.db
					.selectFrom("sessions")
					.select("last_seen_at")
					.executeTakeFirstOrThrow();
				expect(new Date(row.last_seen_at).getTime()).toBeGreaterThan(
					backdated.getTime() + 60_000,
				);
			},
			{ timeout: 3000 },
		);
		expect(socket.ws.readyState).toBe(WebSocket.OPEN);
		await socket.close();
	});
});

dbDescribe("signing out across a new session ID (SPEC.md section 5.3)", () => {
	function logout(token: string) {
		const jar = new CookieJar();
		jar.capture([`${COOKIE}=${token}`]);
		return world.app.inject({
			method: "POST",
			url: "/auth/logout",
			headers: csrfHeaders(jar, PUBLIC_URL),
		});
	}

	async function liveSessions(): Promise<number> {
		const rows = await world.db.selectFrom("sessions").select("id").execute();
		return rows.length;
	}

	test("a just-replaced cookie ends the session it became, and opens nothing else", async () => {
		const jar = await signedIn();
		const old = tokenOf(jar);
		const next = await rotate(jar);
		expect((await me(old)).statusCode).toBe(401);

		const res = await logout(old);
		expect(res.statusCode).toBe(303);
		expect((await me(next)).statusCode).toBe(401);
		expect(await liveSessions()).toBe(0);
		const audited = await world.db
			.selectFrom("audit_events")
			.select("result")
			.where("action", "=", "auth.logout")
			.execute();
		expect(audited).toEqual([{ result: "ok" }]);
	});

	test("a cookie replaced more than 30 seconds ago ends nothing", async () => {
		const jar = await signedIn();
		const old = tokenOf(jar);
		const start = Date.now();
		vi.useFakeTimers({ now: start, toFake: ["Date"] });
		try {
			const next = await rotate(jar);
			vi.setSystemTime(start + 31_000);
			const res = await logout(old);
			expect(res.statusCode).toBe(303);
			expect((await me(next)).statusCode).toBe(200);
			expect(await liveSessions()).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	test("sign-out racing a new ID still ends the session", async () => {
		for (let round = 0; round < 50; round++) {
			await world.db.deleteFrom("sessions").execute();
			const jar = await signedIn();
			const token = tokenOf(jar);
			await Promise.all([rotate(jar).catch(() => null), logout(token)]);
			expect(await liveSessions()).toBe(0);
		}
	});
});
