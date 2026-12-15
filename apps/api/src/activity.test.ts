import { dbTest, insertTestUser } from "@portikus/db/testing";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { ACTIVITY_WRITE_INTERVAL_MS, recordActivity } from "./activity.js";
import { useApiWorld } from "./testing/test-support.js";

/** The once-a-minute activity writer behind idle stop (ADR 0032). */

const world = useApiWorld({ mock: false, server: false });

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-09-25T12:00:00.000Z") });
});

afterEach(() => {
	vi.useRealTimers();
});

async function makeWorkspace(): Promise<string> {
	const row = await world.db
		.insertInto("workspaces")
		.values({
			owner_user_id: await insertTestUser(world.db),
			state: "running",
			label: `ws-${crypto.randomUUID().slice(0, 8)}`,
			idle_stop_at: "2026-09-25T12:05:00.000Z",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function readRow(id: string) {
	return world.db
		.selectFrom("workspaces")
		.select(["last_activity_at", "idle_stop_at"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
}

async function setIdleStop(id: string): Promise<void> {
	await world.db
		.updateTable("workspaces")
		.set({ idle_stop_at: "2026-09-25T13:00:00.000Z" })
		.where("id", "=", id)
		.execute();
}

dbTest("the first activity sets the time and clears Still working", async () => {
	const id = await makeWorkspace();
	await recordActivity(world.db, id);
	const row = await readRow(id);
	expect(row.last_activity_at?.toISOString()).toBe("2026-09-25T12:00:00.000Z");
	expect(row.idle_stop_at).toBeNull();
});

dbTest("activity inside the minute writes nothing; after it, it writes", async () => {
	const id = await makeWorkspace();
	await recordActivity(world.db, id);

	vi.setSystemTime(Date.now() + ACTIVITY_WRITE_INTERVAL_MS - 1);
	await setIdleStop(id);
	await recordActivity(world.db, id);
	let row = await readRow(id);
	expect(row.last_activity_at?.toISOString()).toBe("2026-09-25T12:00:00.000Z");
	expect(row.idle_stop_at).not.toBeNull();

	vi.setSystemTime(Date.now() + 1);
	await recordActivity(world.db, id);
	row = await readRow(id);
	expect(row.last_activity_at?.toISOString()).toBe("2026-09-25T12:01:00.000Z");
	expect(row.idle_stop_at).toBeNull();
});

dbTest("each workspace has its own minute", async () => {
	const first = await makeWorkspace();
	const second = await makeWorkspace();
	await recordActivity(world.db, first);
	await recordActivity(world.db, second);
	expect((await readRow(second)).last_activity_at).not.toBeNull();
	expect((await readRow(second)).idle_stop_at).toBeNull();
});

dbTest("two activities at once make one write", async () => {
	const id = await makeWorkspace();
	const spy = vi.spyOn(world.db, "updateTable");
	try {
		await Promise.all([recordActivity(world.db, id), recordActivity(world.db, id)]);
		expect(spy).toHaveBeenCalledTimes(1);
	} finally {
		spy.mockRestore();
	}
});
