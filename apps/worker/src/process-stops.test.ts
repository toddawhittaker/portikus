/**
 * The worker's side of an administrator's stop (ADR 0087; SPEC.md §20.1,
 * §24.11): each pending request is served once through the controller, its
 * fixed outcome written, a request too old to answer in time is never
 * signalled, and old rows are deleted.
 */
import {
	type InstanceSignalRequest,
	PROCESS_SIGNAL_BUDGET_MS,
	PROCESS_SIGNAL_REPLY_GRACE_MS,
	PROCESS_STOP_WAIT_MS,
	type WorkspaceState,
} from "@portikus/contracts";
import {
	createTestDb,
	hasTestDb,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { ControllerClientError } from "./controller-client.js";
import { FakeControllerClient } from "./fake-controller.js";
import {
	PROCESS_STOP_MAX_AGE_MS,
	PROCESS_STOP_START_WINDOW_MS,
	serveProcessStops,
	startProcessStops,
} from "./process-stops.js";

const skip = !hasTestDb();
let tdb: TestDb;
let controller: FakeControllerClient;

beforeAll(async () => {
	if (skip) return;
	tdb = await createTestDb();
});

afterAll(async () => {
	if (skip) return;
	await tdb.close();
});

beforeEach(async () => {
	if (skip) return;
	await tdb.truncate();
	controller = new FakeControllerClient();
});

async function workspace(
	state: WorkspaceState = "running",
): Promise<{ id: string; instance: string }> {
	const instance = `ws-${Math.random().toString(36).slice(2, 8)}`;
	const row = await tdb.db
		.insertInto("workspaces")
		.values({
			label: `ws${Math.random().toString(36).slice(2, 8)}`,
			owner_user_id: await insertTestUser(tdb.db),
			incus_instance_name: instance,
			agent_address: "10.0.0.9",
			agent_token: "tok",
			state,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: row.id, instance };
}

/** A stop request made `ageMs` ago by the database's clock. */
async function request(
	workspaceId: string,
	opts: { signal?: "SIGTERM" | "SIGKILL"; ageMs?: number } = {},
): Promise<string> {
	const row = await tdb.db
		.insertInto("workspace_process_stops")
		.values({
			workspace_id: workspaceId,
			pid: 4242,
			start_ticks: 90_000,
			signal: opts.signal ?? "SIGTERM",
			requested_at: sql`now() - make_interval(secs => ${(opts.ageMs ?? 0) / 1000})`,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function stopRow(id: string) {
	return tdb.db
		.selectFrom("workspace_process_stops")
		.selectAll()
		.where("id", "=", id)
		.executeTakeFirst();
}

const signalCalls = () => controller.calls.filter((c) => c.method === "signalProcess");

test("the start window leaves the API's wait room for the controller's budget", () => {
	expect(PROCESS_STOP_START_WINDOW_MS).toBe(
		PROCESS_STOP_WAIT_MS - PROCESS_SIGNAL_BUDGET_MS - PROCESS_SIGNAL_REPLY_GRACE_MS,
	);
	expect(PROCESS_STOP_START_WINDOW_MS).toBeGreaterThanOrEqual(2000);
});

test.skipIf(skip)(
	"serves a pending request once and writes the host's outcome",
	async () => {
		const ws = await workspace();
		const id = await request(ws.id, { signal: "SIGKILL" });
		controller.signalResult = { outcome: "running" };
		const { logger, lines } = collectingLogger("debug");
		expect(await serveProcessStops(tdb.db, controller, logger)).toBe(1);
		const row = await stopRow(id);
		expect(row?.outcome).toBe("running");
		expect(row?.done_at).toBeInstanceOf(Date);
		const req: InstanceSignalRequest = { startTicks: 90_000, signal: "SIGKILL" };
		expect(signalCalls()).toEqual([
			{ method: "signalProcess", args: [ws.instance, 4242, req] },
		]);
		// Answered requests are not served again.
		expect(await serveProcessStops(tdb.db, controller, logger)).toBe(0);
		expect(signalCalls()).toHaveLength(1);
		expect(lines).toEqual([]);
	},
);

test.skipIf(skip)(
	"every outcome the controller gives is written as it is",
	async () => {
		for (const outcome of [
			"not_found",
			"changed",
			"protected",
			"exited",
			"running",
			"failed",
		] as const) {
			const ws = await workspace();
			const id = await request(ws.id);
			controller.signalResult = { outcome };
			const { logger } = collectingLogger("debug");
			await serveProcessStops(tdb.db, controller, logger);
			expect((await stopRow(id))?.outcome).toBe(outcome);
		}
	},
);

test.skipIf(skip)(
	"a controller error is answered failed and logged by code only",
	async () => {
		const ws = await workspace();
		const id = await request(ws.id);
		controller.signalResult = new ControllerClientError(
			"TIMEOUT",
			"over budget: miner",
		);
		const { logger, lines } = collectingLogger("debug");
		await serveProcessStops(tdb.db, controller, logger);
		expect((await stopRow(id))?.outcome).toBe("failed");
		expect(lines).toEqual([
			expect.objectContaining({
				msg: "process stop failed",
				workspaceId: ws.id,
				errorCode: "TIMEOUT",
			}),
		]);
		expect(JSON.stringify(lines)).not.toContain("miner");
	},
);

test.skipIf(skip)(
	"a workspace that is not running, or a request too old to answer in time, is failed unsent",
	async () => {
		const stopped = await workspace("stopped");
		const notRunning = await request(stopped.id);
		const ws = await workspace();
		const stale = await request(ws.id, { ageMs: PROCESS_STOP_START_WINDOW_MS + 1000 });
		const { logger } = collectingLogger("debug");
		await serveProcessStops(tdb.db, controller, logger);
		expect((await stopRow(notRunning))?.outcome).toBe("failed");
		expect((await stopRow(stale))?.outcome).toBe("failed");
		expect(signalCalls()).toEqual([]);
	},
);

test.skipIf(skip)(
	"a request another worker holds is skipped, not signalled twice",
	async () => {
		const ws = await workspace();
		const id = await request(ws.id);
		const { logger } = collectingLogger("debug");
		await tdb.db.transaction().execute(async (trx) => {
			await trx
				.selectFrom("workspace_process_stops")
				.select("id")
				.where("id", "=", id)
				.forUpdate()
				.execute();
			// A row held elsewhere is skipped, so it is not counted as served.
			expect(await serveProcessStops(tdb.db, controller, logger)).toBe(0);
		});
		expect(signalCalls()).toEqual([]);
		expect((await stopRow(id))?.outcome).toBeNull();
	},
);

test.skipIf(skip)("rows older than an hour are deleted", async () => {
	const ws = await workspace();
	const old = await request(ws.id, { ageMs: PROCESS_STOP_MAX_AGE_MS + 1000 });
	const fresh = await request(ws.id);
	const { logger } = collectingLogger("debug");
	await serveProcessStops(tdb.db, controller, logger);
	expect(await stopRow(old)).toBeUndefined();
	expect((await stopRow(fresh))?.outcome).toBe("exited");
});

test.skipIf(skip)("the loop serves a request and stops cleanly", async () => {
	const ws = await workspace();
	const id = await request(ws.id);
	const { logger } = collectingLogger("debug");
	const stop = startProcessStops({ db: tdb.db, controller, logger });
	await expect
		.poll(async () => (await stopRow(id))?.outcome ?? null, { timeout: 5000 })
		.toBe("exited");
	stop();
});
