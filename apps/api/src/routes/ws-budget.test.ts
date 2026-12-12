import { createOidcClient } from "@portikus/auth";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	type OpenSocket,
	openWorkspaceSocket,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { createTestDb, dbTest, type TestDb } from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import type { FastifyInstance } from "fastify";
import type { KyselyPlugin } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { toAuthOptions } from "../auth-options.js";
import { buildServer } from "../server.js";
import { PUBLIC_URL, testConfig } from "../testing/test-support.js";
import { MAX_MESSAGES_PER_SECOND } from "./ws.js";

/**
 * A workspace socket's messages and its watcher must not build a database
 * queue that competes with other users for the shared pool (SPEC.md §24.2).
 */

// Counts the frames the server validates as client messages.
const parses = vi.hoisted(() => ({ count: 0 }));
vi.mock("@portikus/contracts", async (importOriginal) => {
	const real = await importOriginal<typeof import("@portikus/contracts")>();
	return {
		...real,
		ClientMessage: {
			...real.ClientMessage,
			safeParse: (value: unknown) => {
				parses.count += 1;
				return real.ClientMessage.safeParse(value);
			},
		},
	};
});

/**
 * While switched on, counts every query, how many are compiled but not yet
 * answered (running or waiting for a pool connection), and can hold each
 * answer until released.
 */
const probe = {
	on: false,
	queries: 0,
	active: 0,
	maxActive: 0,
	gate: null as Promise<void> | null,
};
const probed = new Set<string>();
const allQueriesProbe: KyselyPlugin = {
	transformQuery({ node, queryId }) {
		if (probe.on) {
			probed.add(queryId.queryId);
			probe.queries += 1;
			probe.active += 1;
			probe.maxActive = Math.max(probe.maxActive, probe.active);
		}
		return node;
	},
	async transformResult({ result, queryId }) {
		if (probed.delete(queryId.queryId)) {
			if (probe.gate) await probe.gate;
			probe.active -= 1;
		}
		return result;
	},
};

/** Hold every probed query's answer until the returned function is called. */
function holdQueries(): () => void {
	probe.gate = new Promise((resolve) => {
		releaseHeld = () => {
			probe.gate = null;
			resolve();
		};
	});
	return releaseHeld;
}
let releaseHeld = (): void => {};

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry `check` until it passes. Unlike vi.waitFor it never moves the faked
 * intervals, so the watcher polls only when a test advances it.
 */
async function eventually(check: () => unknown | Promise<unknown>): Promise<void> {
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			await check();
			return;
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await sleep(25);
		}
	}
}

let testDb: TestDb;
let mock: MockOidcProvider;
let app: FastifyInstance;
let alice: CookieJar;
let workspaceId: string;
let socket: OpenSocket | null = null;

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
});

afterAll(async () => {
	await testDb?.close();
	await mock?.close();
});

beforeEach(async () => {
	await testDb.truncate();
	Object.assign(probe, { on: false, queries: 0, active: 0, maxActive: 0, gate: null });
	probed.clear();
	parses.count = 0;
	// The watcher polls on an interval; the tests move it by hand.
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const config = testConfig(mock.issuer);
	app = buildServer({
		db: testDb.db.withPlugin(allQueriesProbe),
		config,
		logger: silentLogger(),
		oidc: createOidcClient(toAuthOptions(config)),
		// The preview registry's own poll stays out of the counts.
		previewPollIntervalMs: 60 * 60 * 1000,
	});
	await app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	await loginAs(app, "alice", alice);
	workspaceId = (
		await app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json().id;
});

afterEach(async () => {
	// A failed test must not leave queries held, or closing the server waits forever.
	releaseHeld();
	probe.on = false;
	await socket?.close();
	socket = null;
	await app?.close();
	vi.useRealTimers();
});

async function lastActivityAt(): Promise<Date | null> {
	const row = await testDb.db
		.selectFrom("workspaces")
		.select("last_activity_at")
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	return row.last_activity_at ? new Date(row.last_activity_at) : null;
}

dbTest(
	"workspace messages coalesce while the database is slow",
	async () => {
		socket = await openWorkspaceSocket(app, workspaceId, alice, PUBLIC_URL);
		await socket.next();
		const before = await lastActivityAt();

		probe.on = true;
		const release = holdQueries();
		// A full budget of frames in each of three seconds; the owner's activity
		// sits in the middle of the last, so later heartbeats must not fold it away.
		const heartbeat = JSON.stringify({ type: "heartbeat" });
		for (let second = 0; second < 3; second += 1) {
			if (second > 0) await sleep(1050);
			for (let i = 0; i < MAX_MESSAGES_PER_SECOND - 1; i += 1) {
				if (second === 2 && i === 10)
					socket.ws.send(JSON.stringify({ type: "activity" }));
				socket.ws.send(heartbeat);
			}
		}
		await sleep(200);

		// One operation in flight for the socket, and nothing queued behind it.
		expect(probe.maxActive).toBe(1);
		expect(probe.queries).toBe(1);

		release();
		// The held operation and one more for everything that came in meanwhile.
		await eventually(async () => {
			expect(probe.active).toBe(0);
			const after = await lastActivityAt();
			expect(after).not.toBeNull();
			expect(after?.getTime()).toBeGreaterThan(before?.getTime() ?? 0);
		});
		expect(probe.maxActive).toBe(1);
		// Session check and presence touch, twice, plus the one activity write.
		expect(probe.queries).toBeLessThanOrEqual(5);

		// The socket stays live: a later heartbeat is still handled.
		probe.queries = 0;
		await sleep(1050);
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
		await eventually(() => expect(probe.queries).toBeGreaterThan(0));
	},
	15_000,
);

dbTest("frames beyond the per-second budget are dropped before parsing", async () => {
	socket = await openWorkspaceSocket(app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	parses.count = 0;
	for (let i = 0; i < 200; i += 1) {
		socket.ws.send(JSON.stringify({ type: "heartbeat" }));
	}
	await sleep(300);
	expect(parses.count).toBe(MAX_MESSAGES_PER_SECOND);

	// A second later the budget is back, so presence keeps flowing.
	await sleep(1000);
	socket.ws.send(JSON.stringify({ type: "heartbeat" }));
	await eventually(() => expect(parses.count).toBe(MAX_MESSAGES_PER_SECOND + 1));
	expect(socket.ws.readyState).toBe(WebSocket.OPEN);
});

dbTest("slow watcher polls do not overlap", async () => {
	socket = await openWorkspaceSocket(app, workspaceId, alice, PUBLIC_URL);
	await socket.next();

	probe.on = true;
	const release = holdQueries();
	for (let tick = 0; tick < 5; tick += 1) {
		vi.advanceTimersByTime(1000);
		await sleep(20);
	}
	// The first poll is still waiting on its first query; no other started.
	expect(probe.queries).toBe(1);
	expect(probe.maxActive).toBe(1);

	release();
	await eventually(() => expect(probe.active).toBe(0));
	// Once it finishes, the next tick polls again.
	const finished = probe.queries;
	vi.advanceTimersByTime(1000);
	await eventually(() => expect(probe.queries).toBeGreaterThan(finished));
	await eventually(() => expect(probe.active).toBe(0));
	expect(probe.maxActive).toBe(1);
});
