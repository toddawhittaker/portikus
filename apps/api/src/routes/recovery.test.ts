import { Writable } from "node:stream";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { MAX_TERMINALS_PER_WORKSPACE, type WorkspaceState } from "@portikus/contracts";
import { createTestDb, hasTestDb, type TestDb } from "@portikus/db/testing";
import { createLogger } from "@portikus/observability";
import type { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { type FakeAgent, startFakeAgent } from "../testing/fake-agent/index.js";
import { settleOperation } from "../testing/project-operation.js";
import { buildTestServer, PUBLIC_URL } from "../testing/test-support.js";
import {
	currentOperation,
	holdLongOperation,
	releaseLongOperation,
	startOperation,
} from "../workspaces/long-operation.js";

vi.mock("../workspaces/long-operation.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../workspaces/long-operation.js")>();
	return { ...actual, startOperation: vi.fn(actual.startOperation) };
});

/**
 * Recovery points through the API (SPEC.md §15, ADR 0020): owner only,
 * a safety point before every restore, and the hooks on archive, delete and
 * a coding agent's session.
 */

const skip = !hasTestDb();
const AGENT_TOKEN = "fake-agent-token";
const SLUG = "secret-plans";
const FILE = `${SLUG}/notes-about-exam.txt`;

let testDb: TestDb;
let mock: MockOidcProvider;
let agent: FakeAgent;
let app: FastifyInstance;
let alice: CookieJar;
let workspaceId: string;
let projectId: string;
let logLines: string[];

beforeAll(async () => {
	if (skip) return;
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
	agent = await startFakeAgent(AGENT_TOKEN);
});

afterAll(async () => {
	if (skip) return;
	await testDb.close();
	await mock.close();
	await agent.close();
});

beforeEach(async () => {
	if (skip) return;
	await testDb.truncate();
	agent.projects.clear();
	agent.files.clear();
	agent.terminals.clear();
	agent.recoveryPoints.clear();
	agent.recoveryFull.clear();
	agent.restoreIncomplete.clear();
	agent.recoveryAsides.clear();
	agent.restoreFailure.clear();
	agent.diffFailure.clear();
	agent.recoveryDeletes.length = 0;
	logLines = [];
	const logger = createLogger({
		service: "api",
		level: "info",
		destination: new Writable({
			write(chunk, _encoding, callback) {
				logLines.push(String(chunk));
				callback();
			},
		}),
	});
	app = buildTestServer(testDb.db, mock.issuer, { AGENT_PORT: agent.port }, logger);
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
	await setState("running");
	const created = await app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/projects`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { name: SLUG, source: "new" },
	});
	projectId = created.json().id;
	writeFile("first draft");
	return async () => {
		await app.close();
	};
});

async function setState(state: WorkspaceState) {
	await testDb.db
		.updateTable("workspaces")
		.set({
			state,
			agent_address: "127.0.0.1",
			agent_token: AGENT_TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
}

function writeFile(content: string) {
	agent.files.set(FILE, { type: "file", content: Buffer.from(content) });
}

function readFile(): string | undefined {
	const node = agent.files.get(FILE);
	return node?.type === "file" ? node.content.toString() : undefined;
}

const base = () => `/workspaces/${workspaceId}/projects/${projectId}/recovery-points`;

function list(jar: CookieJar) {
	return app.inject({
		method: "GET",
		url: base(),
		headers: { cookie: jar.cookieHeader() },
	});
}

function startCreate(jar: CookieJar) {
	return app.inject({
		method: "POST",
		url: base(),
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

/**
 * A point made by hand, followed to its end: 201 with the newest point, as
 * the request answered before it became an operation, or the refusal.
 */
async function create(jar: CookieJar) {
	const done = await settleOperation(
		app,
		jar.cookieHeader(),
		workspaceId,
		await startCreate(jar),
	);
	if (done.statusCode !== 204) return done;
	const [newest] = (await list(jar)).json().points;
	return { statusCode: 201, body: JSON.stringify(newest), json: () => newest };
}

function startRestore(
	jar: CookieJar,
	pointId: string,
	payload: Record<string, unknown> = {},
) {
	return app.inject({
		method: "POST",
		url: `${base()}/${pointId}/restore`,
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload,
	});
}

/** A restore followed to its end, answered as the request did before 202. */
async function restore(
	jar: CookieJar,
	pointId: string,
	payload: Record<string, unknown> = {},
) {
	return settleOperation(
		app,
		jar.cookieHeader(),
		workspaceId,
		await startRestore(jar, pointId, payload),
	);
}

function pointRows() {
	return testDb.db
		.selectFrom("recovery_points")
		.selectAll()
		.orderBy("created_at")
		.execute();
}

test.skipIf(skip)("the owner creates a point and lists it with the usage", async () => {
	const created = await create(alice);
	expect(created.statusCode).toBe(201);
	const point = created.json();
	expect(point.reason).toBe("manual");
	expect(point.sizeBytes).toBe("first draft".length);

	const rows = await pointRows();
	expect(rows).toHaveLength(1);
	expect(rows[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
	expect(rows[0]?.workspace_id).toBe(workspaceId);
	const [row] = rows;
	if (!row) throw new Error("no point row");
	const days = (row.expires_at.getTime() - row.created_at.getTime()) / 86_400_000;
	expect(Math.round(days)).toBe(14);

	const listed = await list(alice);
	expect(listed.statusCode).toBe(200);
	expect(listed.json().points.map((p: { id: string }) => p.id)).toEqual([point.id]);
	expect(listed.json().usage).toEqual({
		usedBytes: "first draft".length,
		quotaBytes: 3 * 1024 ** 3,
	});
});

test.skipIf(skip)("another student and an administrator get 404", async () => {
	const pointId = (await create(alice)).json().id;
	for (const name of ["bob", "carol"]) {
		const jar = new CookieJar();
		await loginAs(app, name, jar);
		for (const response of [
			await list(jar),
			await create(jar),
			await restore(jar, pointId),
		]) {
			expect(response.statusCode).toBe(404);
			expect(response.json().code).toBe("WORKSPACE_NOT_FOUND");
		}
	}
	expect(await pointRows()).toHaveLength(1);
});

test.skipIf(skip)(
	"a stopped workspace lists its points but cannot make one",
	async () => {
		await create(alice);
		await setState("stopped");
		expect((await list(alice)).json().points).toHaveLength(1);
		const refused = await create(alice);
		expect(refused.statusCode).toBe(409);
		expect(refused.json().code).toBe("AGENT_UNAVAILABLE");
	},
);

test.skipIf(skip)("restore puts the files back after a safety point", async () => {
	const pointId = (await create(alice)).json().id;
	writeFile("ruined by an agent");

	const restored = await restore(alice, pointId);
	expect(restored.statusCode).toBe(204);
	expect(readFile()).toBe("first draft");

	const reasons = (await pointRows()).map((row) => row.reason);
	expect(reasons).toEqual(["manual", "before-restore"]);

	const audit = await testDb.db
		.selectFrom("audit_events")
		.selectAll()
		.where("action", "=", "recovery.restored")
		.execute();
	expect(audit).toHaveLength(1);
	expect(audit[0]?.result).toBe("ok");
	expect(audit[0]?.target).toBe(projectId);
	expect(audit[0]?.metadata).toMatchObject({ pointId, reason: "manual" });
	// Ids and the reason only, never a file name or the folder (SPEC.md §24.11).
	const text = JSON.stringify(audit[0]);
	expect(text).not.toContain("notes-about-exam");
	expect(text).not.toContain(SLUG);
});

test.skipIf(skip)("a double-clicked restore joins the first one", async () => {
	const pointId = (await create(alice)).json().id;
	writeFile("ruined by an agent");
	const [first, second] = await Promise.all([
		startRestore(alice, pointId),
		startRestore(alice, pointId),
	]);
	expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
	expect(second.json().id).toBe(first.json().id);
	const done = await settleOperation(app, alice.cookieHeader(), workspaceId, first);
	expect(done.statusCode).toBe(204);
	expect(readFile()).toBe("first draft");
	expect((await pointRows()).map((row) => row.reason)).toEqual([
		"manual",
		"before-restore",
	]);
});

test.skipIf(skip)("restore is refused when the safety point fails", async () => {
	const pointId = (await create(alice)).json().id;
	writeFile("current work");
	agent.recoveryFull.add("");

	const refused = await restore(alice, pointId);
	expect(refused.statusCode).toBe(507);
	expect(refused.json().code).toBe("STORAGE_FULL");
	expect(readFile()).toBe("current work");

	// The student confirmed restoring without saving the current state.
	const allowed = await restore(alice, pointId, { skipSafetyPoint: true });
	expect(allowed.statusCode).toBe(204);
	expect(readFile()).toBe("first draft");
	expect((await pointRows()).map((row) => row.reason)).toEqual(["manual"]);
	const audit = await testDb.db
		.selectFrom("audit_events")
		.select("metadata")
		.where("action", "=", "recovery.restored")
		.executeTakeFirstOrThrow();
	expect(audit.metadata).toMatchObject({ safetyPointId: null });
});

test.skipIf(skip)(
	"skipSafetyPoint does not skip any failure but a full allowance",
	async () => {
		const pointId = (await create(alice)).json().id;
		writeFile("current work");
		// The directory has gone, so the safety point fails for another reason.
		agent.projects.delete(SLUG);

		const refused = await restore(alice, pointId, { skipSafetyPoint: true });
		expect(refused.statusCode).toBe(404);
		expect(refused.json().code).toBe("PROJECT_NOT_FOUND");
		expect(readFile()).toBe("current work");
	},
);

test.skipIf(skip)(
	"a point of another project, or a tampered one, is refused",
	async () => {
		const pointId = (await create(alice)).json().id;
		const other = (
			await app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/projects`,
				headers: csrfHeaders(alice, PUBLIC_URL),
				payload: { name: "other", source: "new" },
			})
		).json().id;
		const wrongProject = await app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/projects/${other}/recovery-points/${pointId}/restore`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: {},
		});
		expect(wrongProject.statusCode).toBe(404);
		expect(wrongProject.json().code).toBe("NOT_FOUND");

		await testDb.db
			.updateTable("recovery_points")
			.set({ sha256: "0".repeat(64) })
			.where("id", "=", pointId)
			.execute();
		writeFile("current work");
		const tampered = await restore(alice, pointId);
		expect(tampered.statusCode).toBe(422);
		expect(readFile()).toBe("current work");
		const audit = await testDb.db
			.selectFrom("audit_events")
			.select("result")
			.where("action", "=", "recovery.restored")
			.executeTakeFirstOrThrow();
		expect(audit.result).toBe("failed");
	},
);

test.skipIf(skip)("an unknown field in the restore body is refused", async () => {
	const pointId = (await create(alice)).json().id;
	const response = await restore(alice, pointId, { force: true });
	expect(response.statusCode).toBe(400);
});

function archive() {
	return app.inject({
		method: "PATCH",
		url: `/workspaces/${workspaceId}/projects/${projectId}`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { state: "archived" },
	});
}

test.skipIf(skip)("archiving makes a before-archive point first", async () => {
	expect((await archive()).statusCode).toBe(200);
	expect((await pointRows()).map((row) => row.reason)).toEqual(["before-archive"]);
});

test.skipIf(skip)("archiving still succeeds when its point fails", async () => {
	agent.recoveryFull.add("");
	const archived = await archive();
	expect(archived.statusCode).toBe(200);
	expect(archived.json().state).toBe("archived");
	expect(await pointRows()).toHaveLength(0);
});

test.skipIf(skip)(
	"deleting a project removes its points and asks the agent to",
	async () => {
		await create(alice);
		const deleted = await app.inject({
			method: "DELETE",
			url: `/workspaces/${workspaceId}/projects/${projectId}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { slug: SLUG },
		});
		expect(deleted.statusCode).toBe(204);
		expect(agent.recoveryDeletes).toEqual([projectId]);
		expect(agent.recoveryPoints.size).toBe(0);
		expect(await pointRows()).toHaveLength(0);
	},
);

function createTerminal(payload: Record<string, unknown>) {
	return app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload,
	});
}

test.skipIf(skip)(
	"swapping a chat's agent makes an agent-session point before the other agent starts",
	async () => {
		const before = agent.requests.length;
		const created = await createTerminal({ projectId, kind: "chat", agent: "claude" });
		expect(created.statusCode).toBe(201);
		const swapped = await app.inject({
			method: "PATCH",
			url: `/workspaces/${workspaceId}/terminals/${created.json().id}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { agent: "codex" },
		});
		expect(swapped.statusCode).toBe(200);
		const points = await pointRows();
		expect(points.map((point) => point.reason)).toEqual([
			"agent-session",
			"agent-session",
		]);
		const urls = agent.requests.slice(before).map((request) => request.url);
		const swap = urls.findIndex((url) => url.endsWith("/chat-agent"));
		const pointsBefore = urls
			.slice(0, swap)
			.filter((url) => url.endsWith("/recovery-points"));
		expect(pointsBefore).toHaveLength(2);
	},
);

test.skipIf(skip)(
	"a coding agent's terminal carries its agent-session point",
	async () => {
		const created = await createTerminal({ projectId, agent: "claude" });
		expect(created.statusCode).toBe(201);
		const [point] = await pointRows();
		if (!point) throw new Error("no point row");
		expect(point.reason).toBe("agent-session");
		expect(created.json().recoveryPointId).toBe(point.id);
		const terminal = await testDb.db
			.selectFrom("terminals")
			.select("recovery_point_id")
			.where("id", "=", created.json().id)
			.executeTakeFirstOrThrow();
		expect(terminal.recovery_point_id).toBe(point.id);

		// The point is what "Restore to before this session" restores.
		writeFile("the agent's changes");
		expect((await restore(alice, point.id)).statusCode).toBe(204);
		expect(readFile()).toBe("first draft");
	},
);

test.skipIf(skip)("the agent session still launches when its point fails", async () => {
	agent.recoveryFull.add("");
	const created = await createTerminal({ projectId, agent: "codex" });
	expect(created.statusCode).toBe(201);
	expect(created.json().recoveryPointId).toBe(null);
});

test.skipIf(skip)(
	"an agent terminal refused at the terminal cap leaves no point",
	async () => {
		for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE - 1; i += 1) {
			expect((await createTerminal({ projectId })).statusCode).toBe(201);
		}
		// Both pass the early count; only the locked insert refuses one.
		const results = await Promise.all([
			createTerminal({ projectId, agent: "claude" }),
			createTerminal({ projectId, agent: "claude" }),
		]);
		const codes = results.map((r) => r.statusCode).sort();
		expect(codes).toEqual([201, 409]);
		const kept = results.find((r) => r.statusCode === 201)?.json().recoveryPointId;
		const points = await pointRows();
		expect(points.map((p) => p.id)).toEqual([kept]);
		expect(agent.recoveryPoints.size).toBe(1);
	},
);

test.skipIf(skip)("a plain terminal makes no point", async () => {
	const created = await createTerminal({ projectId });
	expect(created.statusCode).toBe(201);
	expect(created.json().recoveryPointId).toBe(null);
	expect(await pointRows()).toHaveLength(0);
});

test.skipIf(skip)("a second manual point within 30 seconds is refused", async () => {
	expect((await create(alice)).statusCode).toBe(201);
	const refused = await create(alice);
	expect(refused.statusCode).toBe(429);
	expect(refused.json().code).toBe("RATE_LIMITED");
	expect(refused.json().message).toMatch(/30 seconds/);
	expect(await pointRows()).toHaveLength(1);
});

/** Fill the project to the cap with minute-old agent-session rows. */
async function fillPoints(count: number) {
	const old = new Date(Date.now() - 60_000).toISOString();
	await testDb.db
		.insertInto("recovery_points")
		.values(
			Array.from({ length: count }, () => ({
				id: crypto.randomUUID(),
				project_id: projectId,
				workspace_id: workspaceId,
				reason: "agent-session",
				created_at: old,
				created_by: "worker",
				size_bytes: 1,
				sha256: "0".repeat(64),
				fingerprint: "f",
				expires_at: new Date(Date.now() + 86_400_000).toISOString(),
			})),
		)
		.execute();
}

test.skipIf(skip)("a project at 200 points refuses a manual point", async () => {
	await fillPoints(200);
	const refused = await create(alice);
	expect(refused.statusCode).toBe(409);
	expect(refused.json().message).toMatch(/200 recovery points/);
	expect(agent.recoveryPoints.size).toBe(0);
});

test.skipIf(skip)("a project at 200 points skips the agent-session point", async () => {
	await fillPoints(200);
	const created = await createTerminal({ projectId, agent: "claude" });
	expect(created.statusCode).toBe(201);
	expect(created.json().recoveryPointId).toBe(null);
	expect(agent.recoveryPoints.size).toBe(0);
	// Operators see the skip by ids only (ADR 0012); the student sees nothing.
	const warning = logLines
		.map((line) => JSON.parse(line))
		.find((line) => line.msg === "agent-session recovery point skipped: point cap");
	expect(warning).toMatchObject({ workspaceId, projectId, level: "warn" });
	expect(JSON.stringify(warning)).not.toContain(SLUG);
});

test.skipIf(skip)("create and restore wait out a pending operation", async () => {
	const pointId = (await create(alice)).json().id;
	await testDb.db
		.updateTable("workspaces")
		.set({
			pending_operation: "rebuild",
			pending_operation_at: new Date().toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
	for (const response of [await create(alice), await restore(alice, pointId)]) {
		expect(response.statusCode).toBe(409);
		expect(response.json().code).toBe("OPERATION_PENDING");
	}
	expect(await pointRows()).toHaveLength(1);
});

test.skipIf(skip)(
	"a refused create records no operation and keeps the last finished one",
	async () => {
		// The first create finishes and is the workspace's record.
		expect((await create(alice)).statusCode).toBe(201);
		const finished = currentOperation(workspaceId);
		expect(finished).toMatchObject({ kind: "recovery-point", state: "succeeded" });

		// Too soon after the first: the rate limit refuses.
		expect((await startCreate(alice)).statusCode).toBe(429);
		expect(currentOperation(workspaceId)).toEqual(finished);

		// A pending maintenance operation refuses too.
		await testDb.db
			.updateTable("workspaces")
			.set({
				pending_operation: "rebuild",
				pending_operation_at: new Date().toISOString(),
			})
			.where("id", "=", workspaceId)
			.execute();
		expect((await startCreate(alice)).statusCode).toBe(409);
		expect(currentOperation(workspaceId)).toEqual(finished);

		// And so does a project at the cap.
		await testDb.db
			.updateTable("workspaces")
			.set({ pending_operation: null, pending_operation_at: null })
			.where("id", "=", workspaceId)
			.execute();
		await fillPoints(200);
		await sql`update recovery_points set created_at = now() - interval '60 seconds' where reason = 'manual'`.execute(
			testDb.db,
		);
		expect((await startCreate(alice)).statusCode).toBe(409);
		expect(currentOperation(workspaceId)).toEqual(finished);
		// Each refusal gave the slot back.
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a restore refused for a pending operation records no operation and keeps the last finished one",
	async () => {
		const pointId = (await create(alice)).json().id;
		// A finished restore is the workspace's record.
		expect((await restore(alice, pointId)).statusCode).toBe(204);
		const finished = currentOperation(workspaceId);
		expect(finished).toMatchObject({ kind: "restore", state: "succeeded" });

		await testDb.db
			.updateTable("workspaces")
			.set({
				pending_operation: "rebuild",
				pending_operation_at: new Date().toISOString(),
			})
			.where("id", "=", workspaceId)
			.execute();
		const refused = await startRestore(alice, pointId);
		expect(refused.statusCode).toBe(409);
		expect(refused.json().code).toBe("OPERATION_PENDING");
		// A reload would read this record; it must still be the finished restore.
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

/**
 * Holds the next restore's pending check open until `release` is called, so
 * a repeat can arrive while the first still holds the slot. `fail` makes the
 * check throw instead.
 */
function holdPendingCheck() {
	let used = false;
	let open!: (failure: boolean) => void;
	const gate = new Promise<boolean>((resolve) => {
		open = resolve;
	});
	let reached!: () => void;
	const waiting = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const original = testDb.db.selectFrom.bind(testDb.db);
	const hold = <T extends object>(target: T): T =>
		new Proxy(target, {
			get(object, property) {
				const value = Reflect.get(object, property) as unknown;
				if (property === "executeTakeFirst") {
					return async (...args: unknown[]) => {
						reached();
						if (await gate) throw new Error("the pending check failed");
						return (value as (...a: unknown[]) => unknown).apply(object, args);
					};
				}
				if (typeof value !== "function") return value;
				return (...args: unknown[]) => {
					const next = (value as (...a: unknown[]) => unknown).apply(object, args);
					return typeof next === "object" && next !== null ? hold(next) : next;
				};
			},
		});
	// Only the first read of `pending_operation` is held: the restore's own check.
	const spy = vi.spyOn(testDb.db, "selectFrom").mockImplementation(((table: string) => {
		const builder = (original as (t: string) => object)(table);
		if (table !== "workspaces") return builder;
		return new Proxy(builder, {
			get(object, property) {
				const value = Reflect.get(object, property) as (...a: unknown[]) => object;
				if (property !== "select") return value.bind(object);
				return (...args: unknown[]) => {
					const next = value.apply(object, args);
					if (args[0] !== "pending_operation" || used) return next;
					used = true;
					return hold(next);
				};
			},
		});
	}) as never);
	return {
		waiting,
		release: (fail = false) => open(fail),
		restore: () => spy.mockRestore(),
	};
}

/** Two clicks, the second while the first's pending check is held. */
async function clickTwiceDuringCheck(
	start: () => ReturnType<typeof startCreate>,
	fail = false,
) {
	const held = holdPendingCheck();
	try {
		const first = start();
		await held.waiting;
		const second = start();
		// Let the second reach the first's check.
		await new Promise((resolve) => setTimeout(resolve, 100));
		held.release(fail);
		return await Promise.all([first, second]);
	} finally {
		held.restore();
	}
}

function doubleClickDuringCheck(pointId: string, fail = false) {
	return clickTwiceDuringCheck(() => startRestore(alice, pointId), fail);
}

function createTwiceDuringCheck(fail = false) {
	return clickTwiceDuringCheck(() => startCreate(alice), fail);
}

test.skipIf(skip)(
	"a repeat sent while the pending check runs joins the restore that follows",
	async () => {
		const pointId = (await create(alice)).json().id;
		const [first, second] = await doubleClickDuringCheck(pointId);
		expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
		expect(second.json().id).toBe(first.json().id);
		await settleOperation(app, alice.cookieHeader(), workspaceId, first);
	},
);

test.skipIf(skip)(
	"a repeat sent while the pending check runs gets the same refusal and no record",
	async () => {
		const pointId = (await create(alice)).json().id;
		const finished = currentOperation(workspaceId);
		await testDb.db
			.updateTable("workspaces")
			.set({
				pending_operation: "rebuild",
				pending_operation_at: new Date().toISOString(),
			})
			.where("id", "=", workspaceId)
			.execute();
		const answers = await doubleClickDuringCheck(pointId);
		for (const answer of answers) {
			expect(answer.statusCode).toBe(409);
			expect(answer.json().code).toBe("OPERATION_PENDING");
		}
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a pending check that fails answers a repeat with an error and gives the slot back",
	async () => {
		const pointId = (await create(alice)).json().id;
		const finished = currentOperation(workspaceId);
		const answers = await doubleClickDuringCheck(pointId, true);
		expect(answers.map((answer) => answer.statusCode)).toEqual([500, 500]);
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a restore that cannot start answers a waiting repeat with an error and gives the slot back",
	async () => {
		const pointId = (await create(alice)).json().id;
		const finished = currentOperation(workspaceId);
		vi.mocked(startOperation).mockImplementationOnce(() => {
			throw new Error("the operation could not start");
		});
		const answers = await doubleClickDuringCheck(pointId);
		expect(answers.map((answer) => answer.statusCode)).toEqual([500, 500]);
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a repeat sent while a create's checks run joins the point that follows",
	async () => {
		const [first, second] = await createTwiceDuringCheck();
		expect([first.statusCode, second.statusCode]).toEqual([202, 202]);
		expect(second.json().id).toBe(first.json().id);
		await settleOperation(app, alice.cookieHeader(), workspaceId, first);
		expect(await pointRows()).toHaveLength(1);
	},
);

test.skipIf(skip)(
	"a repeat sent while a create's checks run gets the same pending refusal and no record",
	async () => {
		const finished = currentOperation(workspaceId);
		await testDb.db
			.updateTable("workspaces")
			.set({
				pending_operation: "rebuild",
				pending_operation_at: new Date().toISOString(),
			})
			.where("id", "=", workspaceId)
			.execute();
		const answers = await createTwiceDuringCheck();
		for (const answer of answers) {
			expect(answer.statusCode).toBe(409);
			expect(answer.json().code).toBe("OPERATION_PENDING");
		}
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a repeat sent while a create's checks run gets the same rate limit refusal",
	async () => {
		expect((await create(alice)).statusCode).toBe(201);
		const answers = await createTwiceDuringCheck();
		for (const answer of answers) {
			expect(answer.statusCode).toBe(429);
			expect(answer.json().code).toBe("RATE_LIMITED");
		}
		expect(await pointRows()).toHaveLength(1);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a repeat sent while a create's checks run gets the same point cap refusal",
	async () => {
		await fillPoints(200);
		const answers = await createTwiceDuringCheck();
		for (const answer of answers) {
			expect(answer.statusCode).toBe(409);
			expect(answer.json().code).toBe("BUSY");
		}
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
	},
);

test.skipIf(skip)(
	"a create whose check fails answers a repeat with an error, gives the slot back and clears the entry",
	async () => {
		const finished = currentOperation(workspaceId);
		const answers = await createTwiceDuringCheck(true);
		expect(answers.map((answer) => answer.statusCode)).toEqual([500, 500]);
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
		// A later click runs its own checks instead of waiting on the failed one.
		expect((await create(alice)).statusCode).toBe(201);
	},
);

test.skipIf(skip)(
	"a create that cannot start answers a waiting repeat with an error, gives the slot back and clears the entry",
	async () => {
		const finished = currentOperation(workspaceId);
		vi.mocked(startOperation).mockImplementationOnce(() => {
			throw new Error("the operation could not start");
		});
		const answers = await createTwiceDuringCheck();
		expect(answers.map((answer) => answer.statusCode)).toEqual([500, 500]);
		expect(currentOperation(workspaceId)).toEqual(finished);
		expect(holdLongOperation(workspaceId)).toBe(true);
		releaseLongOperation(workspaceId);
		expect((await create(alice)).statusCode).toBe(201);
	},
);

test.skipIf(skip)(
	"a restore whose check fails clears the entry, so a later click runs its own check",
	async () => {
		const pointId = (await create(alice)).json().id;
		const answers = await doubleClickDuringCheck(pointId, true);
		expect(answers.map((answer) => answer.statusCode)).toEqual([500, 500]);
		expect((await restore(alice, pointId)).statusCode).toBe(204);
	},
);

test.skipIf(skip)(
	"a restore sent while a create's checks run meets the held slot and does not wait",
	async () => {
		const pointId = (await create(alice)).json().id;
		await sql`update recovery_points set created_at = now() - interval '60 seconds'`.execute(
			testDb.db,
		);
		const held = holdPendingCheck();
		try {
			const first = startCreate(alice);
			await held.waiting;
			const other = await startRestore(alice, pointId);
			expect(other.statusCode).toBe(409);
			expect(other.json().code).toBe("OPERATION_IN_PROGRESS");
			held.release();
			const created = await first;
			expect(created.statusCode).toBe(202);
			await settleOperation(app, alice.cookieHeader(), workspaceId, created);
		} finally {
			held.restore();
		}
	},
);

test.skipIf(skip)("refusing for a pending operation gives the slot back", async () => {
	const pointId = (await create(alice)).json().id;
	await testDb.db
		.updateTable("workspaces")
		.set({
			pending_operation: "rebuild",
			pending_operation_at: new Date().toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
	expect((await create(alice)).statusCode).toBe(409);
	expect(holdLongOperation(workspaceId)).toBe(true);
	releaseLongOperation(workspaceId);
	expect((await restore(alice, pointId)).statusCode).toBe(409);
	expect(holdLongOperation(workspaceId)).toBe(true);
	releaseLongOperation(workspaceId);
});

test.skipIf(skip)(
	"a restore and a maintenance request never both go ahead",
	async () => {
		const pointId = (await create(alice)).json().id;
		for (let i = 0; i < 20; i++) {
			await testDb.db
				.updateTable("workspaces")
				.set({ pending_operation: null, pending_operation_at: null })
				.where("id", "=", workspaceId)
				.execute();
			const [restored, reset] = await Promise.all([
				restore(alice, pointId),
				app.inject({
					method: "POST",
					url: `/workspaces/${workspaceId}/reset-docker`,
					headers: csrfHeaders(alice, PUBLIC_URL),
				}),
			]);
			expect(restored.statusCode === 204 || reset.statusCode === 202).toBe(true);
			if (restored.statusCode === 204 && reset.statusCode === 202) {
				// Both is fine only when the restore had finished before the
				// reset was requested; the unsafe order audits the reset first.
				const rows = await testDb.db
					.selectFrom("audit_events")
					.select("action")
					.where("action", "in", [
						"recovery.restored",
						"workspace.docker_reset_requested",
					])
					.orderBy("id", "desc")
					.limit(2)
					.execute();
				expect(rows.map((row) => row.action)).toEqual([
					"workspace.docker_reset_requested",
					"recovery.restored",
				]);
			}
		}
	},
);

test.skipIf(skip)("a partial restore tells the student how to undo it", async () => {
	const pointId = (await create(alice)).json().id;
	agent.restoreIncomplete.add("");
	const failed = await restore(alice, pointId);
	expect(failed.statusCode).toBe(500);
	expect(failed.json().message).toBe(
		"The project may be partly restored. Restore the 'Before restore' point to undo.",
	);
});

test.skipIf(skip)(
	"a full home folder during the restore step is a plain failure",
	async () => {
		const pointId = (await create(alice)).json().id;
		agent.restoreFailure.set("", [507, "STORAGE_FULL"]);
		const failed = await restore(alice, pointId);
		expect(failed.statusCode).toBe(500);
		expect(failed.json()).toEqual({
			code: "INTERNAL",
			message:
				"Your home folder is full, so nothing was restored. Free some space and try again.",
		});
	},
);

test.skipIf(skip)(
	"a partial restore without a safety point names the aside folder",
	async () => {
		const pointId = (await create(alice)).json().id;
		agent.recoveryFull.add("");
		agent.restoreIncomplete.add("");
		const failed = await restore(alice, pointId, { skipSafetyPoint: true });
		expect(failed.statusCode).toBe(500);
		expect(failed.json().message).toBe(
			`The project may be partly restored. Your earlier files are kept in a folder named .portikus-aside-${pointId} in the projects folder. Copy back what you need, then delete it under Kept folders in the Recovery points dialog.`,
		);
	},
);

test.skipIf(skip)("a leftover rollback copy refuses the restore", async () => {
	const pointId = (await create(alice)).json().id;
	agent.restoreFailure.set("", [409, "ROLLBACK_COPY_EXISTS"]);
	const refused = await restore(alice, pointId);
	expect(refused.statusCode).toBe(409);
	expect(refused.json().message).toBe(
		`Files set aside by an earlier restore of this point are in the folder ~/projects/.portikus-aside-${pointId}. Copy back anything you need, delete that folder under Kept folders in the Recovery points dialog, then restore again. You can restore a different point in the meantime.`,
	);
});

const asides = () => `/workspaces/${workspaceId}/projects/${projectId}/recovery-asides`;

function listAsides(jar: CookieJar) {
	return app.inject({
		method: "GET",
		url: asides(),
		headers: { cookie: jar.cookieHeader() },
	});
}

function deleteAside(jar: CookieJar, pointId: string) {
	return app.inject({
		method: "DELETE",
		url: `${asides()}/${pointId}`,
		headers: csrfHeaders(jar, PUBLIC_URL),
	});
}

/** A folder in the fake agent, as a failed restore of `pointId` leaves one. */
function seedAside(pointId: string) {
	const kept = agent.recoveryAsides.get("") ?? new Map();
	kept.set(pointId, {
		pointId,
		modifiedAt: new Date().toISOString(),
		fileCount: 3,
		sizeBytes: 300,
		complete: true,
	});
	agent.recoveryAsides.set("", kept);
}

test.skipIf(skip)(
	"a partial restore's kept folder is listed, then deleted with an audit row",
	async () => {
		const point = (await create(alice)).json();
		agent.restoreIncomplete.add("");
		expect((await restore(alice, point.id)).statusCode).toBe(500);

		const listed = await listAsides(alice);
		expect(listed.statusCode).toBe(200);
		expect(listed.json().folders).toEqual([
			expect.objectContaining({
				pointId: point.id,
				pointCreatedAt: point.createdAt,
				fileCount: 2,
				complete: true,
			}),
		]);

		const deleted = await deleteAside(alice, point.id);
		expect(deleted.statusCode).toBe(204);
		expect(agent.recoveryAsides.get("")?.size).toBe(0);
		expect((await listAsides(alice)).json().folders).toEqual([]);

		const audit = await testDb.db
			.selectFrom("audit_events")
			.selectAll()
			.where("action", "=", "recovery.aside_deleted")
			.execute();
		expect(audit).toHaveLength(1);
		expect(audit[0]?.actor).toMatch(/^user:/);
		expect(audit[0]?.target).toBe(projectId);
		expect(audit[0]?.result).toBe("ok");
		expect(audit[0]?.metadata).toMatchObject({
			pointId: point.id,
			fileCount: 2,
			sizeBytes: 2048,
		});
		expect(JSON.stringify(audit[0]?.metadata)).not.toContain(".portikus-aside");
		expect(logLines.join("")).not.toContain("notes-about-exam");
	},
);

test.skipIf(skip)(
	"only folders this project's points or restores name are listed or deleted",
	async () => {
		const other = (
			await app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/projects`,
				headers: csrfHeaders(alice, PUBLIC_URL),
				payload: { name: "other-work", source: "new" },
			})
		).json().id as string;
		await settleOperation(
			app,
			alice.cookieHeader(),
			workspaceId,
			await app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/projects/${other}/recovery-points`,
				headers: csrfHeaders(alice, PUBLIC_URL),
			}),
		);
		const otherPoint = (
			await testDb.db
				.selectFrom("recovery_points")
				.select("id")
				.where("project_id", "=", other)
				.executeTakeFirstOrThrow()
		).id;
		const stranger = "11111111-2222-4333-8444-555555555555";
		seedAside(otherPoint);
		seedAside(stranger);

		// A restore was audited, then its point expired: still this project's.
		const expired = (await create(alice)).json().id as string;
		agent.restoreIncomplete.add("");
		await restore(alice, expired);
		await testDb.db.deleteFrom("recovery_points").where("id", "=", expired).execute();

		const listed = (await listAsides(alice)).json().folders;
		expect(listed.map((f: { pointId: string }) => f.pointId)).toEqual([expired]);
		expect(listed[0].pointCreatedAt).toBeNull();

		for (const id of [otherPoint, stranger]) {
			const refused = await deleteAside(alice, id);
			expect(refused.statusCode).toBe(404);
		}
		expect(agent.recoveryAsides.get("")?.has(otherPoint)).toBe(true);
		expect(agent.recoveryAsides.get("")?.has(stranger)).toBe(true);
		expect((await deleteAside(alice, "not-a-uuid")).statusCode).toBe(400);
	},
);

test.skipIf(skip)(
	"another student and an administrator cannot see or delete kept folders",
	async () => {
		const pointId = (await create(alice)).json().id;
		seedAside(pointId);
		for (const name of ["bob", "carol"]) {
			const jar = new CookieJar();
			await loginAs(app, name, jar);
			for (const response of [await listAsides(jar), await deleteAside(jar, pointId)]) {
				expect(response.statusCode).toBe(404);
			}
		}
		expect(agent.recoveryAsides.get("")?.has(pointId)).toBe(true);
	},
);

test.skipIf(skip)("kept folders need a running workspace", async () => {
	await setState("stopped");
	const refused = await listAsides(alice);
	expect(refused.statusCode).toBe(409);
	expect(refused.json().code).toBe("AGENT_UNAVAILABLE");
});

function diff(jar: CookieJar, pointId: string, path = "notes-about-exam.txt") {
	return app.inject({
		method: "GET",
		url: `${base()}/${pointId}/diff?${new URLSearchParams({ path })}`,
		headers: { cookie: jar.cookieHeader() },
	});
}

test.skipIf(skip)("the owner compares a file with a point's version", async () => {
	const pointId = (await create(alice)).json().id;
	writeFile("second draft");
	const compared = await diff(alice, pointId);
	expect(compared.statusCode).toBe(200);
	expect(compared.json()).toEqual({
		status: "M",
		before: "first draft",
		after: "second draft",
		binary: false,
		tooLarge: false,
	});
});

test.skipIf(skip)(
	"another student's point id is 404 in the owner's project",
	async () => {
		const bob = new CookieJar();
		await loginAs(app, "bob", bob);
		const bobWorkspace = (
			await app.inject({
				method: "POST",
				url: "/workspaces",
				headers: csrfHeaders(bob, PUBLIC_URL),
			})
		).json().id;
		await testDb.db
			.updateTable("workspaces")
			.set({ state: "running", agent_address: "127.0.0.1", agent_token: AGENT_TOKEN })
			.where("id", "=", bobWorkspace)
			.execute();
		const bobProject = (
			await app.inject({
				method: "POST",
				url: `/workspaces/${bobWorkspace}/projects`,
				headers: csrfHeaders(bob, PUBLIC_URL),
				payload: { name: "bobs-work", source: "new" },
			})
		).json().id;
		const bobPoint = (
			await app.inject({
				method: "POST",
				url: `/workspaces/${bobWorkspace}/projects/${bobProject}/recovery-points`,
				headers: csrfHeaders(bob, PUBLIC_URL),
			})
		).json().id;
		expect(bobPoint).toMatch(/^[0-9a-f-]{36}$/);

		const refused = await diff(alice, bobPoint);
		expect(refused.statusCode).toBe(404);
		expect(refused.json().code).toBe("NOT_FOUND");

		// Alice's own point is 404 to another student and to an administrator.
		const alicePoint = (await create(alice)).json().id;
		for (const name of ["bob", "carol"]) {
			const jar = new CookieJar();
			await loginAs(app, name, jar);
			const response = await diff(jar, alicePoint);
			expect(response.statusCode).toBe(404);
			expect(response.json().code).toBe("WORKSPACE_NOT_FOUND");
		}
	},
);

test.skipIf(skip)(
	"a path that leaves the project is refused before the agent",
	async () => {
		const pointId = (await create(alice)).json().id;
		for (const path of ["../other/x", "/etc/passwd", "a/./b", ""]) {
			const refused = await diff(alice, pointId, path);
			expect(refused.statusCode).toBe(400);
			expect(refused.json().code).toBe("VALIDATION_FAILED");
		}
	},
);

test.skipIf(skip)("the recorded hash is the one the agent checks", async () => {
	const pointId = (await create(alice)).json().id;
	await testDb.db
		.updateTable("recovery_points")
		.set({ sha256: "f".repeat(64) })
		.where("id", "=", pointId)
		.execute();
	const refused = await diff(alice, pointId);
	expect(refused.statusCode).toBe(422);
});

test.skipIf(skip)("a slow read becomes a timeout the browser can explain", async () => {
	const pointId = (await create(alice)).json().id;
	agent.diffFailure.set("", [504, "RECOVERY_READ_TIMEOUT"]);
	const slow = await diff(alice, pointId);
	expect(slow.statusCode).toBe(504);
	expect(slow.json().code).toBe("RECOVERY_READ_TIMEOUT");
});

test.skipIf(skip)(
	"a second point diff while one runs is refused, then allowed once it ends",
	async () => {
		const pointId = (await create(alice)).json().id;
		const held = agent.holdNextDiff();
		const first = diff(alice, pointId);
		await held.reached;
		const second = await diff(alice, pointId);
		expect(second.statusCode).toBe(429);
		expect(second.json().code).toBe("RATE_LIMITED");
		held.release();
		expect((await first).statusCode).toBe(200);
		expect((await diff(alice, pointId)).statusCode).toBe(200);
	},
);

test.skipIf(skip)("a file in neither the point nor the project is 404", async () => {
	const pointId = (await create(alice)).json().id;
	const missing = await diff(alice, pointId, "never-there.txt");
	expect(missing.statusCode).toBe(404);
	expect(missing.json().code).toBe("FILE_NOT_FOUND");
});

test.skipIf(skip)(
	"making a point answers 202 at once and finishes in the background (SPEC.md 15.6)",
	async () => {
		const started = await startCreate(alice);
		expect(started.statusCode).toBe(202);
		expect(started.json()).toMatchObject({
			kind: "recovery-point",
			state: "running",
			projectId,
			pointId: null,
		});
		const done = await settleOperation(app, alice.cookieHeader(), workspaceId, started);
		expect(done.statusCode).toBe(204);
		expect(await pointRows()).toHaveLength(1);
	},
);

test.skipIf(skip)("a point the agent cannot make fails its operation", async () => {
	agent.recoveryFull.add("");
	const response = await create(alice);
	expect(response.statusCode).toBe(507);
	expect(await pointRows()).toHaveLength(0);
	// The slot is free again.
	expect(holdLongOperation(workspaceId)).toBe(true);
	releaseLongOperation(workspaceId);
});

test.skipIf(skip)(
	"a restore answers 202 with an operation naming the point",
	async () => {
		const pointId = (await create(alice)).json().id;
		const started = await startRestore(alice, pointId);
		expect(started.statusCode).toBe(202);
		expect(started.json()).toMatchObject({
			kind: "restore",
			state: "running",
			projectId,
			pointId,
		});
		const done = await settleOperation(app, alice.cookieHeader(), workspaceId, started);
		expect(done.statusCode).toBe(204);
	},
);
