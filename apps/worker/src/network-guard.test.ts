import { type InstanceUsage, THROTTLE_LIFTED_TITLE } from "@portikus/contracts";
import { hasTestDb, insertTestUser } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { sql } from "kysely";
import { beforeEach, expect, test } from "vitest";
import { FakeControllerClient } from "./fake-controller.js";
import { createGuard } from "./guard.js";
import { clearGuardAtStop } from "./lifecycle.js";
import { createLimitsSync } from "./limits.js";
import { useTestDb } from "./test-db.js";

const skip = !hasTestDb();
const tdb = useTestDb();
let counter = 0;

const T0 = new Date("2026-09-25T12:00:00.000Z").getTime();
/** Bytes one minute at this many Mbit/s moves. */
const perMinute = (mbit: number) => (mbit * 1e6 * 60) / 8;

beforeEach(async () => {
	if (skip) return;
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
});

async function insertWorkspace(): Promise<{
	id: string;
	instance: string;
	owner: string;
}> {
	counter++;
	const instance = `ws-net-${counter}`;
	const owner = await insertTestUser(tdb.db, { display_name: "Pat Example" });
	const row = await tdb.db
		.insertInto("workspaces")
		.values({
			label: instance,
			owner_user_id: owner,
			incus_instance_name: instance,
			state: "running",
			desired_state: "running",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: row.id, instance, owner };
}

async function throttleOf(id: string) {
	const row = await tdb.db
		.selectFrom("workspaces")
		.select("network_throttle")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	return row.network_throttle;
}

async function audits(id: string, prefix = "workspace.network") {
	const rows = await tdb.db
		.selectFrom("audit_events")
		.select(["actor", "action", "metadata"])
		.where("target", "=", id)
		.orderBy("id")
		.execute();
	return rows.filter((r) => r.action.startsWith(prefix));
}

async function notices(userId: string) {
	return tdb.db
		.selectFrom("notifications")
		.select(["title", "body", "site_alert"])
		.where("user_id", "=", userId)
		.orderBy("id")
		.execute();
}

async function sampleCount(id: string): Promise<number> {
	const rows = await tdb.db
		.selectFrom("workspace_usage_samples")
		.select("id")
		.where("workspace_id", "=", id)
		.execute();
	return rows.length;
}

/** A simulated instance on a fixed clock; `up` and `down` give Mbit/s in each minute. */
function harness(opts: {
	instance: string;
	up?: (minute: number) => number;
	down?: (minute: number) => number;
}) {
	const controller = new FakeControllerClient();
	const { logger } = collectingLogger();
	let minute = 0;
	let rx = 0;
	let tx = 0;
	const up = opts.up ?? (() => 0);
	const down = opts.down ?? (() => 0);
	const usage = (): InstanceUsage => ({
		name: opts.instance,
		cpuUsageNs: minute * 1e9,
		bootMarker: 1000,
		cpuLimit: 2,
		memoryBytes: 1,
		memoryLimitBytes: 100,
		cpuAllowance: null,
		rxBytes: rx,
		txBytes: tx,
	});
	const tick = createGuard({
		db: tdb.db,
		controller,
		logger,
		now: () => new Date(T0 + minute * 60_000),
	});
	return {
		get minute() {
			return minute;
		},
		at: (m: number) => new Date(T0 + m * 60_000),
		async tick() {
			controller.usageResult = [usage()];
			await tick();
		},
		/** Run `n` minutes, one tick at the end of each. */
		async steps(n: number) {
			for (let i = 0; i < n; i++) {
				rx += perMinute(down(minute));
				tx += perMinute(up(minute));
				minute++;
				controller.usageResult = [usage()];
				await tick();
			}
		},
	};
}

// ADR 0089: only the direction above its threshold over a full window is slowed.
test.skipIf(skip)(
	"a heavy upload throttles only the upload, once the window is full, and tells the owner and administrators",
	async () => {
		const ws = await insertWorkspace();
		const admin = await insertTestUser(tdb.db, { role: "administrator" });
		const h = harness({ instance: ws.instance, up: () => 8, down: () => 50 });
		await h.tick();
		await h.steps(14);
		// Fourteen minutes of samples: the 15-minute window is still short.
		expect(await throttleOf(ws.id)).toBeNull();
		await h.steps(1);

		expect(await throttleOf(ws.id)).toEqual({
			at: h.at(15).toISOString(),
			windowMinutes: 15,
			up: { averageMbit: 8, thresholdMbit: 5, rateMbit: 2 },
			down: null,
		});
		expect(await audits(ws.id)).toEqual([
			{
				actor: "worker",
				action: "workspace.network_throttled",
				metadata: {
					windowMinutes: 15,
					up: { averageMbit: 8, thresholdMbit: 5, rateMbit: 2 },
					down: null,
				},
			},
		]);
		const owner = await notices(ws.owner);
		expect(owner).toHaveLength(1);
		expect(owner[0]?.body).toContain("2 Mbit/s up");
		const toAdmin = await notices(admin);
		expect(toAdmin).toHaveLength(1);
		expect(toAdmin[0]?.site_alert).toBe(true);
		expect(JSON.stringify(toAdmin)).not.toContain("Pat Example");

		// One throttle, one notice each: later ticks write nothing more.
		await h.steps(3);
		expect(await audits(ws.id)).toHaveLength(1);
		expect(await notices(admin)).toHaveLength(1);
	},
);

test.skipIf(skip)("a heavy download throttles only the download", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, down: () => 150 });
	await h.tick();
	await h.steps(15);
	const throttle = await throttleOf(ws.id);
	expect(throttle?.up).toBeNull();
	expect(throttle?.down).toEqual({
		averageMbit: 150,
		thresholdMbit: 100,
		rateMbit: 10,
	});
});

test.skipIf(skip)(
	"use at the threshold, or with the guard off, is not throttled",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, up: () => 5, down: () => 100 });
		await h.tick();
		await h.steps(20);
		expect(await throttleOf(ws.id)).toBeNull();

		const busy = await insertWorkspace();
		await tdb.db
			.updateTable("settings")
			.set({ network_guard_enabled: false })
			.execute();
		const off = harness({ instance: busy.instance, up: () => 50 });
		await off.tick();
		await off.steps(20);
		expect(await throttleOf(busy.id)).toBeNull();
	},
);

// ADR 0089: a lift needs a full quiet period after the throttle, below half the rate.
test.skipIf(skip)(
	"a throttle lifts after the quiet period below half its rate, and keeps the samples",
	async () => {
		const ws = await insertWorkspace();
		// Heavy for 15 minutes, then 1.5 Mbit/s (not quiet: above half of 2), then 0.5.
		const h = harness({
			instance: ws.instance,
			up: (m) => (m < 15 ? 8 : m < 35 ? 1.5 : 0.5),
		});
		await h.tick();
		await h.steps(15);
		expect(await throttleOf(ws.id)).not.toBeNull();
		await h.steps(20);
		expect(await throttleOf(ws.id)).not.toBeNull();
		const before = await sampleCount(ws.id);
		await h.steps(15);

		expect(await throttleOf(ws.id)).toBeNull();
		expect(await sampleCount(ws.id)).toBe(before + 15);
		const lifted = (await audits(ws.id)).at(-1);
		expect(lifted).toEqual({
			actor: "worker",
			action: "workspace.network_throttle_lifted",
			metadata: expect.objectContaining({ reason: "idle", downMbit: 0 }),
		});
		expect((await notices(ws.owner)).map((n) => n.title)).toContain(
			THROTTLE_LIFTED_TITLE,
		);
	},
);

// A lift keeps the samples, so use from before it must not throttle again at once.
test.skipIf(skip)("use from before a lift does not throttle again", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, up: (m) => (m < 15 ? 30 : 0) });
	await h.tick();
	await h.steps(15);
	expect(await throttleOf(ws.id)).not.toBeNull();

	// An administrator lifts it a minute later.
	await h.steps(1);
	await tdb.db.updateTable("workspaces").set({ network_throttle: null }).execute();
	await sql`insert into audit_events (actor, target, action, result, metadata, at)
		values ('user:x', ${ws.id}, 'workspace.network_throttle_lifted', 'ok',
			'{"reason":"administrator"}', ${h.at(16).toISOString()})`.execute(tdb.db);

	// The window still averages 30 Mbit/s over the 15 minutes before the lift.
	await h.steps(5);
	expect(await throttleOf(ws.id)).toBeNull();
});

// ADR 0089: no hold; the throttle drops at stop, audited, samples kept.
test.skipIf(skip)(
	"a stop clears the network throttle and keeps the samples",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, up: () => 8 });
		await h.tick();
		await h.steps(15);
		expect(await throttleOf(ws.id)).not.toBeNull();
		const before = await sampleCount(ws.id);

		await clearGuardAtStop(tdb.db, ws.id);

		expect(await throttleOf(ws.id)).toBeNull();
		expect(await sampleCount(ws.id)).toBe(before);
		expect((await audits(ws.id)).at(-1)).toEqual({
			actor: "worker",
			action: "workspace.network_throttle_lifted",
			metadata: { reason: "stopped" },
		});
	},
);

// ADR 0089: the cap and the throttle are two fields; an edit during a throttle wins once lifted.
test.skipIf(skip)(
	"an administrator's cap set during a throttle is kept, and applies after the lift",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, up: (m) => (m < 15 ? 8 : 0) });
		await h.tick();
		await h.steps(15);
		expect(await throttleOf(ws.id)).not.toBeNull();

		const controller = new FakeControllerClient();
		const sync = createLimitsSync({
			db: tdb.db,
			controller,
			logger: collectingLogger().logger,
		});
		const lastSet = () =>
			controller.calls.filter((c) => c.method === "setLimits").at(-1)?.args[1];

		await tdb.db
			.updateTable("workspaces")
			.set({ limits_config: JSON.stringify({ networkUpMbit: 4 }) })
			.where("id", "=", ws.id)
			.execute();
		await sync();
		expect(lastSet()).toMatchObject({ networkUpMbit: 2, networkDownMbit: 200 });

		// Quiet for the lift period: the guard lifts, and the sync restores the cap.
		await h.steps(15);
		expect(await throttleOf(ws.id)).toBeNull();
		await sync();
		expect(lastSet()).toMatchObject({ networkUpMbit: 4, networkDownMbit: 200 });
	},
);
