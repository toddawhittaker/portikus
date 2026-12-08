/**
 * The administrator's process list and stop (ADR 0037; SPEC.md §20.1, §24.11).
 * Admin-only; Refresh and Stop only write request rows (ADR 0087): a
 * stand-in worker answers the stop with what the host saw, the agent is never
 * asked, and nothing names a process or its command line.
 */
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import type { ProcessStopOutcome } from "@portikus/contracts";
import { createTestDb, dbTest, type TestDb } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { type FakeAgent, startFakeAgent } from "../testing/fake-agent/index.js";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";
import { STOP_WAIT_MS } from "../workspaces/process-stop.js";
import { ADMIN_STOP_NOTIFICATION_TITLE } from "./admin-processes.js";

const AGENT_TOKEN = "fake-agent-token";
const SECRET_LINE = "node server.js --token=zzsecret";

let testDb: TestDb;
let mock: MockOidcProvider;
let agent: FakeAgent;
let app: FastifyInstance;
let lines: Record<string, unknown>[];
let alice: CookieJar;
let bob: CookieJar;
let carol: CookieJar;
let workspaceId: string;

async function makeWorkspace(jar: CookieJar, running: boolean): Promise<string> {
	const id = (
		await app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(jar, PUBLIC_URL),
		})
	).json().id;
	await testDb.db
		.updateTable("workspaces")
		.set({
			state: running ? "running" : "stopped",
			agent_address: "127.0.0.1",
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.execute();
	return id;
}

function stop(
	jar: CookieJar,
	pid: number | string,
	payload: unknown = { startTicks: 100 },
	id = workspaceId,
) {
	return app.inject({
		method: "POST",
		url: `/admin/workspaces/${id}/processes/${pid}/stop`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: payload as Record<string, unknown>,
	});
}

async function stopRequests() {
	return testDb.db.selectFrom("workspace_process_stops").selectAll().execute();
}

async function audits() {
	return testDb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "workspace.process_stopped")
		.execute();
}

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({ redirectUris: [`${PUBLIC_URL}/auth/callback`] });
	agent = await startFakeAgent(AGENT_TOKEN);
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
	await agent.close();
});

beforeEach(async () => {
	await testDb.truncate();
	agent.processes.set("", [
		{
			pid: 1,
			command: "systemd",
			cpuPercent: 0,
			residentBytes: 1,
			startTicks: 1,
			stoppable: false,
			commandLine: null,
		},
		{
			pid: 7,
			command: "zzname",
			cpuPercent: 90,
			residentBytes: 1,
			startTicks: 100,
			stoppable: true,
			commandLine: SECRET_LINE,
		},
		{
			pid: 8,
			command: "stubborn",
			cpuPercent: 90,
			residentBytes: 1,
			startTicks: 200,
			stoppable: true,
			commandLine: SECRET_LINE,
			ignoresTerm: true,
		},
	]);
	const collected = collectingLogger("debug");
	lines = collected.lines;
	app = buildTestServer(
		testDb.db,
		mock.issuer,
		{ AGENT_PORT: agent.port },
		collected.logger,
	);
	await app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	bob = new CookieJar();
	carol = new CookieJar();
	await loginAs(app, "alice", alice);
	await loginAs(app, "bob", bob);
	await loginAs(app, "carol", carol);
	workspaceId = await makeWorkspace(alice, true);
	return async () => {
		await app.close();
	};
});

function refresh(jar: CookieJar, id = workspaceId) {
	return app.inject({
		method: "POST",
		url: `/admin/workspaces/${id}/processes/refresh`,
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

function read(jar: CookieJar, id = workspaceId) {
	return app.inject({
		method: "GET",
		url: `/admin/workspaces/${id}/processes`,
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

async function ownerOf(id: string): Promise<string> {
	const row = await testDb.db
		.selectFrom("workspaces")
		.select("owner_user_id")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	return row.owner_user_id;
}

async function notificationsFor(userId: string) {
	return testDb.db
		.selectFrom("notifications")
		.selectAll()
		.where("user_id", "=", userId)
		.execute();
}

dbTest("with no snapshot yet the read is empty", async () => {
	const response = await read(carol);
	expect(response.statusCode).toBe(200);
	expect(response.json()).toEqual({
		requestedAt: null,
		takenAt: null,
		processes: [],
		error: null,
	});
});

dbTest("Refresh writes a request row and answers 202 without calling out", async () => {
	const response = await refresh(carol);
	expect(response.statusCode).toBe(202);
	const { requestedAt } = response.json();
	const row = await testDb.db
		.selectFrom("workspace_process_snapshots")
		.selectAll()
		.where("workspace_id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	expect(row.requested_at.toISOString()).toBe(requestedAt);
	expect(row.taken_at).toBeNull();
	const reads = await testDb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "workspace.processes_read")
		.execute();
	expect(reads).toHaveLength(1);
	expect(reads[0]).toMatchObject({
		target: workspaceId,
		result: "ok",
		metadata: null,
	});
	expect(reads[0]?.actor).not.toBe(`user:${await ownerOf(workspaceId)}`);
	expect(agent.processes.get("")?.map((p) => p.pid)).toEqual([1, 7, 8]);
	const again = await refresh(carol);
	expect(again.statusCode).toBe(202);
	const after = await read(carol);
	expect(after.json().requestedAt).toBe(again.json().requestedAt);
	expect(after.json().takenAt).toBeNull();
});

dbTest("the read returns what the worker wrote", async () => {
	const rows = [
		{
			pid: 7,
			uid: 1000,
			name: "zzname",
			startTicks: 100,
			cpuPercent: 90,
			residentBytes: 4096,
			protected: false,
		},
	];
	await testDb.db
		.insertInto("workspace_process_snapshots")
		.values({
			workspace_id: workspaceId,
			requested_at: "2026-09-26T10:00:00.000Z",
			taken_at: "2026-09-26T10:00:02.000Z",
			processes: JSON.stringify(rows),
		})
		.execute();
	expect((await read(carol)).json()).toEqual({
		requestedAt: "2026-09-26T10:00:00.000Z",
		takenAt: "2026-09-26T10:00:02.000Z",
		processes: rows,
		error: null,
	});
});

dbTest("a stored row carrying a command line is not passed on", async () => {
	await testDb.db
		.insertInto("workspace_process_snapshots")
		.values({
			workspace_id: workspaceId,
			requested_at: "2026-09-26T10:00:00.000Z",
			taken_at: "2026-09-26T10:00:02.000Z",
			processes: JSON.stringify([
				{
					pid: 7,
					uid: 1000,
					name: "zzname",
					startTicks: 1,
					cpuPercent: 1,
					residentBytes: 1,
					protected: false,
					commandLine: SECRET_LINE,
				},
			]),
		})
		.execute();
	const body = (await read(carol)).json();
	expect(body.processes).toEqual([]);
	expect(body.error).toBe("BAD_SNAPSHOT");
	expect(JSON.stringify(body)).not.toContain("zzsecret");
});

dbTest("students get 403 on every admin process route", async () => {
	for (const jar of [alice, bob]) {
		expect((await read(jar)).statusCode).toBe(403);
		expect((await refresh(jar)).statusCode).toBe(403);
		expect((await stop(jar, 7)).statusCode).toBe(403);
	}
	expect(await stopRequests()).toEqual([]);
});

dbTest("a missing workspace is 404 and a stopped one 409", async () => {
	const missing = "00000000-0000-4000-8000-000000000000";
	expect((await read(carol, missing)).statusCode).toBe(404);
	expect((await refresh(carol, missing)).statusCode).toBe(404);
	expect((await stop(carol, 7, { startTicks: 100 }, missing)).statusCode).toBe(404);
	const stopped = await makeWorkspace(bob, false);
	const refused = await refresh(carol, stopped);
	expect(refused.statusCode).toBe(409);
	expect(refused.json().code).toBe("WORKSPACE_NOT_RUNNING");
	expect((await stop(carol, 7, { startTicks: 100 }, stopped)).statusCode).toBe(409);
	expect(await stopRequests()).toEqual([]);
});

/**
 * Answer the pending stop request as the worker would, with what the
 * host saw, and return the request.
 */
async function answerStop(outcome: ProcessStopOutcome) {
	let id: string | undefined;
	await expect
		.poll(async () => {
			const row = await testDb.db
				.selectFrom("workspace_process_stops")
				.select("id")
				.where("done_at", "is", null)
				.executeTakeFirst();
			id = row?.id;
			return id;
		})
		.toBeDefined();
	return testDb.db
		.updateTable("workspace_process_stops")
		.set({ outcome, done_at: new Date() })
		.where("id", "=", id as string)
		.returningAll()
		.executeTakeFirstOrThrow();
}

/** The admin's stop, answered by the stand-in worker. */
async function stopAnswered(
	outcome: ProcessStopOutcome,
	pid: number,
	payload: unknown = { startTicks: 100 },
) {
	const response = stop(carol, pid, payload);
	const request = await answerStop(outcome);
	return { response: await response, request };
}

/** Requests the fake agent saw to any process route. */
function agentProcessCalls() {
	return agent.requests.filter((r) => r.url.startsWith("/processes"));
}

dbTest(
	"an administrator's stop asks the host, audits what it saw, tells the student, and names no process",
	async () => {
		const { response, request } = await stopAnswered("exited", 7);
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ pid: 7, exited: true });
		expect(request).toMatchObject({
			workspace_id: workspaceId,
			pid: 7,
			start_ticks: "100",
			signal: "SIGTERM",
		});
		expect(request.requested_by).not.toBeNull();
		const rows = await audits();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.metadata).toEqual({
			pid: 7,
			signal: "SIGTERM",
			exited: true,
			source: "host",
		});
		const student = await ownerOf(workspaceId);
		expect(rows[0]?.actor).toBe(`user:${request.requested_by}`);
		expect(rows[0]?.actor).not.toBe(`user:${student}`);
		const notes = await notificationsFor(student);
		expect(notes).toHaveLength(1);
		expect(notes[0]?.title).toBe(ADMIN_STOP_NOTIFICATION_TITLE);
		expect(notes[0]?.tone).toBe("neutral");
		const everything =
			JSON.stringify(rows) + JSON.stringify(notes) + JSON.stringify(lines);
		expect(everything).not.toContain("zzname");
		expect(everything).not.toContain("zzsecret");
	},
);

dbTest("the administrator's stop never calls the workspace agent", async () => {
	const before = agentProcessCalls().length;
	await stopAnswered("exited", 7);
	await stopAnswered("protected", 1, { startTicks: 1 });
	expect(agentProcessCalls()).toHaveLength(before);
});

dbTest("a hostile agent changes nothing: only the host's answer counts", async () => {
	// The agent would claim pid 7 is gone and refuse everything else; the
	// host says pid 8 is still running and pid 7 ended.
	agent.processes.set("", []);
	const survived = await stopAnswered("running", 8, { startTicks: 200 });
	expect(survived.response.json()).toEqual({ pid: 8, exited: false });
	const ended = await stopAnswered("exited", 7);
	expect(ended.response.json()).toEqual({ pid: 7, exited: true });
	expect((await audits()).map((row) => row.metadata)).toEqual(
		expect.arrayContaining([
			{ pid: 8, signal: "SIGTERM", exited: false, source: "host" },
			{ pid: 7, signal: "SIGTERM", exited: true, source: "host" },
		]),
	);
});

dbTest("Force stop asks the host for SIGKILL", async () => {
	const term = await stopAnswered("running", 8, { startTicks: 200 });
	expect(term.response.json()).toEqual({ pid: 8, exited: false });
	const kill = await stopAnswered("exited", 8, { startTicks: 200, force: true });
	expect(kill.request.signal).toBe("SIGKILL");
	expect(kill.response.json()).toEqual({ pid: 8, exited: true });
	expect((await audits()).map((row) => row.metadata)).toEqual(
		expect.arrayContaining([
			{ pid: 8, signal: "SIGTERM", exited: false, source: "host" },
			{ pid: 8, signal: "SIGKILL", exited: true, source: "host" },
		]),
	);
	// Only the stop that ended the process tells the student.
	expect(await notificationsFor(await ownerOf(workspaceId))).toHaveLength(1);
});

dbTest("a stop the process survived is audited but tells nobody", async () => {
	expect((await stopAnswered("running", 8)).response.json().exited).toBe(false);
	expect(await audits()).toHaveLength(1);
	expect(await notificationsFor(await ownerOf(workspaceId))).toEqual([]);
});

dbTest(
	"the host's refusals answer in our words, with no audit or notification",
	async () => {
		const gone = (await stopAnswered("not_found", 99)).response;
		expect(gone.statusCode).toBe(404);
		expect(gone.json().code).toBe("PROCESS_NOT_FOUND");
		const changed = (await stopAnswered("changed", 7, { startTicks: 101 })).response;
		expect(changed.statusCode).toBe(409);
		expect(changed.json().code).toBe("PROCESS_CHANGED");
		const guarded = (await stopAnswered("protected", 1, { startTicks: 1 })).response;
		expect(guarded.statusCode).toBe(403);
		expect(guarded.json()).toEqual({
			code: "PROCESS_PROTECTED",
			message:
				"Portikus protects this process. Stop the whole workspace with Stop instead.",
		});
		const failed = (await stopAnswered("failed", 7)).response;
		expect(failed.statusCode).toBe(502);
		expect(failed.json()).toEqual({
			code: "CONTROLLER_UNAVAILABLE",
			message:
				"The process could not be stopped. Stop the whole workspace with Stop instead.",
		});
		// The failed stop may still have signalled: its row says so, with no
		// process name and no notification (SPEC.md 24.11).
		expect(await audits()).toEqual([
			expect.objectContaining({
				result: "failed",
				metadata: { pid: 7, signal: "SIGTERM", exited: false, source: "host" },
			}),
		]);
		expect(await notificationsFor(await ownerOf(workspaceId))).toEqual([]);
	},
);

dbTest(
	"a stop the worker never answers fails after the wait, with no audit",
	async () => {
		const response = stop(carol, 7);
		await expect.poll(async () => (await stopRequests()).length).toBe(1);
		// The wait runs out: the API's clock jumps past it.
		const later = Date.now() + STOP_WAIT_MS + 1000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(later);
		try {
			const answered = await response;
			expect(answered.statusCode).toBe(502);
			expect(answered.json().code).toBe("CONTROLLER_UNAVAILABLE");
		} finally {
			clock.mockRestore();
		}
		// No answer: a signal may have gone out, so the row says "no_answer".
		expect(await audits()).toEqual([
			expect.objectContaining({
				result: "no_answer",
				metadata: { pid: 7, signal: "SIGTERM", exited: null, source: "host" },
			}),
		]);
		// The worker later answers the stale request "failed" unsent.
		await answerStop("failed");
		// The lock is released: the next stop is served.
		expect((await stopAnswered("exited", 7)).response.statusCode).toBe(200);
	},
);

dbTest("a student's and an administrator's stop share one lock", async () => {
	const hold = agent.holdNextStop();
	const first = app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/processes/7/stop`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { startTicks: 100 },
	});
	await hold.reached;
	const second = await stop(carol, 8, { startTicks: 200 });
	expect(second.statusCode).toBe(409);
	expect(second.json().code).toBe("STOP_IN_PROGRESS");
	hold.release();
	expect((await first).statusCode).toBe(200);
	expect(await stopRequests()).toEqual([]);
});

dbTest("a bad pid or body is refused before any request is written", async () => {
	for (const pid of ["0", "-1", "abc", "99999999999"]) {
		expect((await stop(carol, pid)).statusCode, pid).toBe(400);
	}
	expect((await stop(carol, 7, { startTicks: 100, extra: 1 })).statusCode).toBe(400);
	expect(await stopRequests()).toEqual([]);
});
