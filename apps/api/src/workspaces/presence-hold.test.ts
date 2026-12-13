import {
	createTestDb,
	dbTest,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { afterAll, beforeAll, beforeEach, expect, vi } from "vitest";
import { PRESENCE_INTERVAL_MS } from "./presence.js";
import { holdPresence } from "./presence-hold.js";

/** Every browser connection opens, refreshes and drops presence one way (SPEC.md §6.4). */

let testDb: TestDb;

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

async function seenAt(connectionId: string): Promise<Date | undefined> {
	const row = await testDb.db
		.selectFrom("workspace_connections")
		.select("last_seen_at")
		.where("id", "=", connectionId)
		.executeTakeFirst();
	return row?.last_seen_at;
}

dbTest("a hold opens a row, refreshes it, and release drops it once", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const { logger } = collectingLogger();
		const workspaceId = await makeWorkspace();
		const hold = await holdPresence(testDb.db, workspaceId, logger);
		const first = await seenAt(hold.connectionId);
		expect(first).toBeDefined();
		await new Promise((resolve) => setTimeout(resolve, 20));
		await vi.advanceTimersByTimeAsync(PRESENCE_INTERVAL_MS);
		await expect
			.poll(async () => (await seenAt(hold.connectionId))?.getTime())
			.toBeGreaterThan(first?.getTime() ?? 0);
		await hold.release();
		await hold.release();
		expect(await seenAt(hold.connectionId)).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});

dbTest("a hold the caller refreshes starts no timer", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const { logger } = collectingLogger();
		const hold = await holdPresence(testDb.db, await makeWorkspace(), logger, {
			refreshOnTimer: false,
		});
		expect(vi.getTimerCount()).toBe(0);
		await hold.release();
	} finally {
		vi.useRealTimers();
	}
});

dbTest("a failed drop is logged, not thrown", async () => {
	const { logger, lines } = collectingLogger();
	const workspaceId = await makeWorkspace();
	const hold = await holdPresence(testDb.db, workspaceId, logger);
	const spy = vi.spyOn(testDb.db, "deleteFrom").mockImplementation(() => {
		throw new Error("database down");
	});
	try {
		await expect(hold.release()).resolves.toBeUndefined();
	} finally {
		spy.mockRestore();
	}
	expect(lines.map((line) => line.msg)).toContain(
		"failed to delete workspace connection",
	);
	expect(lines.find((line) => line.connectionId === hold.connectionId)).toBeDefined();
});
