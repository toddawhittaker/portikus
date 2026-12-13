import { PassThrough } from "node:stream";
import {
	createTestDb,
	dbTest,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { silentLogger } from "@portikus/observability";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { openPresence, PRESENCE_INTERVAL_MS } from "./presence.js";
import { holdPresenceWhile } from "./presence-hold.js";

/**
 * A streaming download counts as presence for as long as it streams, so the
 * idle stop does not cut it off when no page is open (SPEC.md §6.4, §11.2).
 */

let testDb: TestDb;
const log = silentLogger();

beforeAll(async () => {
	testDb = await createTestDb();
});

afterAll(async () => {
	await testDb.close();
});

beforeEach(async () => {
	await testDb.truncate();
});

async function makeWorkspace(): Promise<string> {
	const row = await testDb.db
		.insertInto("workspaces")
		.values({
			owner_user_id: await insertTestUser(testDb.db),
			state: "running",
			label: `ws-${crypto.randomUUID().slice(0, 8)}`,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function connections(workspaceId: string): Promise<number> {
	const rows = await testDb.db
		.selectFrom("workspace_connections")
		.select("id")
		.where("workspace_id", "=", workspaceId)
		.execute();
	return rows.length;
}

async function until(check: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 5000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("condition never held");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

dbTest("a stream holds presence until it ends", async () => {
	const workspaceId = await makeWorkspace();
	const stream = new PassThrough();
	await holdPresenceWhile(testDb.db, workspaceId, stream, log);
	expect(await connections(workspaceId)).toBe(1);
	stream.end("zip bytes");
	stream.resume();
	await until(async () => (await connections(workspaceId)) === 0);
});

dbTest("an aborted stream gives presence back", async () => {
	const workspaceId = await makeWorkspace();
	const stream = new PassThrough();
	await holdPresenceWhile(testDb.db, workspaceId, stream, log);
	expect(await connections(workspaceId)).toBe(1);
	stream.destroy(new Error("browser went away"));
	await until(async () => (await connections(workspaceId)) === 0);
});

dbTest("a stream that ends while presence opens leaves no row", async () => {
	const workspaceId = await makeWorkspace();
	const stream = new PassThrough();
	const held = holdPresenceWhile(testDb.db, workspaceId, stream, log);
	stream.destroy();
	await held;
	await until(async () => (await connections(workspaceId)) === 0);
});

const HOUR = 60 * 60_000;

/** Make a workspace look idle for two hours with "Still working?" showing. */
async function makeIdle(workspaceId: string): Promise<void> {
	await testDb.db
		.updateTable("workspaces")
		.set({
			last_activity_at: new Date(Date.now() - 2 * HOUR).toISOString(),
			idle_stop_at: new Date(Date.now() + 60_000).toISOString(),
		})
		.where("id", "=", workspaceId)
		.execute();
}

async function idleState(workspaceId: string) {
	return testDb.db
		.selectFrom("workspaces")
		.select(["last_activity_at", "idle_stop_at"])
		.where("id", "=", workspaceId)
		.executeTakeFirstOrThrow();
}

async function isActive(workspaceId: string): Promise<boolean> {
	const ws = await idleState(workspaceId);
	return (
		ws.idle_stop_at === null &&
		(ws.last_activity_at?.getTime() ?? 0) > Date.now() - 2 * PRESENCE_INTERVAL_MS
	);
}

// A long download is something the owner asked for, so it counts as activity
// for as long as it streams and the idle stop never arms (SPEC.md 6.4).
dbTest("a streaming download counts as activity until it ends", async () => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	try {
		const workspaceId = await makeWorkspace();
		await makeIdle(workspaceId);
		const stream = new PassThrough();
		await holdPresenceWhile(testDb.db, workspaceId, stream, log);
		expect(await isActive(workspaceId)).toBe(true);

		// Hours into the download, every refresh keeps it active.
		await makeIdle(workspaceId);
		await vi.advanceTimersByTimeAsync(2 * HOUR);
		await until(() => isActive(workspaceId));

		stream.destroy();
		await until(async () => (await connections(workspaceId)) === 0);
		await makeIdle(workspaceId);
		await vi.advanceTimersByTimeAsync(5 * PRESENCE_INTERVAL_MS);
		expect((await idleState(workspaceId)).idle_stop_at).not.toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

// An open tab alone is not activity, so a forgotten one still idles out (SPEC.md 6.4).
dbTest("an open tab holds presence but is not activity", async () => {
	const workspaceId = await makeWorkspace();
	await makeIdle(workspaceId);
	await openPresence(testDb.db, workspaceId, crypto.randomUUID());
	expect(await connections(workspaceId)).toBe(1);
	const ws = await idleState(workspaceId);
	expect(ws.idle_stop_at).not.toBeNull();
	expect(ws.last_activity_at?.getTime()).toBeLessThan(Date.now() - HOUR);
});
