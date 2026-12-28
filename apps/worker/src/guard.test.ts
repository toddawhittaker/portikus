import {
	type InstanceUsage,
	SAMPLE_RETENTION_MINUTES,
	THROTTLE_LIFTED_TITLE,
} from "@portikus/contracts";
import { hasTestDb, insertTestUser } from "@portikus/db/testing";
import { collectingLogger } from "@portikus/observability/testing";
import { sql } from "kysely";
import { beforeEach, expect, test } from "vitest";
import { FakeControllerClient } from "./fake-controller.js";
import { createGuard } from "./guard.js";
import { useTestDb } from "./test-db.js";

const skip = !hasTestDb();
const tdb = useTestDb();
let counter = 0;

const GiB = 2 ** 30;
const MINUTE_NS = 60e9;
const T0 = new Date("2026-09-25T12:00:00.000Z").getTime();

beforeEach(async () => {
	if (skip) return;
	await tdb.db
		.insertInto("settings")
		.values({ id: 1, shutdown_grace_seconds: 600 })
		.execute();
});

async function insertWorkspace(
	overrides: Record<string, unknown> = {},
): Promise<{ id: string; instance: string }> {
	counter++;
	const instance = `ws-guard-${counter}`;
	const row = await tdb.db
		.insertInto("workspaces")
		.values({
			label: instance,
			owner_user_id: await insertTestUser(tdb.db),
			incus_instance_name: instance,
			state: "running",
			desired_state: "running",
			...overrides,
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return { id: row.id, instance };
}

async function row(id: string) {
	return tdb.db
		.selectFrom("workspaces")
		.select(["cpu_throttle", "memory_flag"])
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
}

async function audits(id: string) {
	return tdb.db
		.selectFrom("audit_events")
		.select(["actor", "action", "result", "metadata"])
		.where("target", "=", id)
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

/**
 * A simulated instance on a fixed clock. `busy(minute)` is the fraction of
 * its four CPUs used in that minute; `memory(minute)` the fraction of its
 * memory limit.
 */
function harness(opts: {
	instance: string;
	busy?: (minute: number) => number;
	memory?: (minute: number) => number;
}) {
	const controller = new FakeControllerClient();
	const { logger } = collectingLogger();
	let minute = 0;
	let cpuNs = 0;
	let boot = 1000;
	let rx = 0;
	let allowance: string | null = null;
	const busy = opts.busy ?? (() => 0.1);
	const memory = opts.memory ?? (() => 0.1);
	const usage = (): InstanceUsage => ({
		name: opts.instance,
		cpuUsageNs: Math.round(cpuNs),
		bootMarker: boot,
		cpuLimit: 4,
		memoryBytes: Math.round(memory(minute) * 6 * GiB),
		memoryLimitBytes: 6 * GiB,
		cpuAllowance: allowance,
		rxBytes: rx,
		txBytes: 0,
	});
	const now = () => new Date(T0 + minute * 60_000);
	let tick = createGuard({ db: tdb.db, controller, logger, now });
	const refresh = () => {
		controller.usageResult = [usage()];
	};
	refresh();
	// Record allowance writes the way Incus would, unless the call is set to fail.
	const original = controller.setCpuAllowance.bind(controller);
	controller.setCpuAllowance = async (name, value) => {
		await original(name, value);
		allowance = value;
	};
	return {
		controller,
		now,
		get minute() {
			return minute;
		},
		/** Tick at the current minute. */
		async tick() {
			refresh();
			await tick();
		},
		/** Advance one minute of CPU use, then tick. */
		async step() {
			cpuNs += busy(minute) * 4 * MINUTE_NS;
			rx += 1e6;
			minute++;
			refresh();
			await tick();
		},
		/**
		 * One minute that ends in a reboot from inside the workspace: the
		 * counter restarts and reads `afterNs` at the tick, the marker changes
		 * unless `sameMarker` (a restarted init that reused the old PID).
		 */
		async rebootStep(afterNs: number, sameMarker = false) {
			minute++;
			cpuNs = afterNs;
			rx = 0;
			if (!sameMarker) boot++;
			refresh();
			await tick();
		},
		async steps(n: number) {
			for (let i = 0; i < n; i++) await this.step();
		},
		/** A new guard over the same database, as after a worker restart. */
		restartWorker() {
			tick = createGuard({ db: tdb.db, controller, logger, now });
		},
		/** Stopped for `n` minutes with no samples, then started: the counter and allowance reset. */
		stopFor(n: number) {
			minute += n;
			cpuNs = 0;
			rx = 0;
			boot++;
			allowance = null;
		},
		set allowance(value: string | null) {
			allowance = value;
		},
		get allowance() {
			return allowance;
		},
		allowanceCalls() {
			return controller.calls.filter((c) => c.method === "setCpuAllowance");
		},
	};
}

// SPEC.md 19.4: a share of 100% is the whole limit, which Incus reports as no throttle.
test.skipIf(skip)(
	"a throttle at a 100% share writes nothing tick after tick",
	async () => {
		const ws = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5, throttleSharePercent: 100 }),
		});
		const h = harness({ instance: ws.instance, busy: () => 1 });
		await h.tick();
		await h.steps(8);
		expect((await row(ws.id)).cpu_throttle).toMatchObject({
			sharePercent: 100,
			allowance: "400ms/100ms",
		});
		expect(h.allowanceCalls()).toHaveLength(0);
		expect((await audits(ws.id)).map((a) => a.action)).toEqual([
			"workspace.cpu_throttled",
		]);
	},
);

// SPEC.md 19.4: the slice is a share of the limit in force, not of the one at throttle time.
test.skipIf(skip).each([
	{ from: 4, to: 1, stored: "100ms/100ms", wanted: "25ms/100ms" },
	{ from: 2, to: 4, stored: "50ms/100ms", wanted: "100ms/100ms" },
])(
	"a throttle follows a site CPU limit change from $from to $to",
	async ({ to, stored, wanted }) => {
		const ws = await insertWorkspace({
			cpu_throttle: JSON.stringify({
				at: new Date(T0).toISOString(),
				averagePercent: 100,
				thresholdPercent: 80,
				windowMinutes: 30,
				sharePercent: 25,
				allowance: stored,
			}),
		});
		const controller = new FakeControllerClient();
		const { logger } = collectingLogger();
		const usage: InstanceUsage = {
			name: ws.instance,
			cpuUsageNs: MINUTE_NS,
			bootMarker: 7,
			cpuLimit: to,
			memoryBytes: GiB,
			memoryLimitBytes: 4 * GiB,
			cpuAllowance: stored,
			rxBytes: 0,
			txBytes: 0,
		};
		controller.usageResult = [usage];
		const tick = createGuard({
			db: tdb.db,
			controller,
			logger,
			now: () => new Date(T0),
		});
		const writes = () => controller.calls.filter((c) => c.method === "setCpuAllowance");

		await tick();
		expect(writes().map((c) => c.args)).toEqual([[ws.instance, wanted]]);

		// Once Incus holds it, nothing more is written.
		controller.usageResult = [{ ...usage, cpuAllowance: wanted }];
		await tick();
		expect(writes()).toHaveLength(1);
	},
);

test.skipIf(skip)(
	"a steady 100% workspace is throttled at the first full window, not before",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 1 });
		await h.tick();
		await h.steps(29);
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		expect(h.allowanceCalls()).toHaveLength(0);

		await h.step();
		const throttle = (await row(ws.id)).cpu_throttle;
		expect(throttle).toMatchObject({
			averagePercent: 100,
			thresholdPercent: 80,
			windowMinutes: 30,
			sharePercent: 25,
			allowance: "100ms/100ms",
		});
		expect(h.allowanceCalls().map((c) => c.args)).toEqual([
			[ws.instance, "100ms/100ms"],
		]);
		expect(h.allowance).toBe("100ms/100ms");

		// A second tick writes nothing more.
		await h.step();
		expect(h.allowanceCalls()).toHaveLength(1);
		const rows = await audits(ws.id);
		expect(rows).toEqual([
			{
				actor: "worker",
				action: "workspace.cpu_throttled",
				result: "ok",
				metadata: {
					averagePercent: 100,
					thresholdPercent: 80,
					windowMinutes: 30,
					sharePercent: 25,
					allowance: "100ms/100ms",
				},
			},
		]);
	},
);

// ADR 0089: each sample keeps eth0's counters, so the usage columns and the network guard can read them.
test.skipIf(skip)("each sample stores eth0's byte counters", async () => {
	const ws = await insertWorkspace();
	const controller = new FakeControllerClient();
	const { logger } = collectingLogger();
	controller.usageResult = [
		{
			name: ws.instance,
			cpuUsageNs: MINUTE_NS,
			bootMarker: 7,
			cpuLimit: 2,
			memoryBytes: GiB,
			memoryLimitBytes: 4 * GiB,
			cpuAllowance: null,
			rxBytes: 9_000_000_000,
			txBytes: 1234,
		},
	];
	const tick = createGuard({ db: tdb.db, controller, logger, now: () => new Date(T0) });
	await tick();
	const stored = await tdb.db
		.selectFrom("workspace_usage_samples")
		.select(["rx_bytes", "tx_bytes"])
		.where("workspace_id", "=", ws.id)
		.execute();
	expect(stored).toEqual([{ rx_bytes: "9000000000", tx_bytes: "1234" }]);
});

/** The controller's seed builder is not a workspace; the guard never judges it. */
test.skipIf(skip)(
	"a busy Docker seed builder in the usage list is ignored",
	async () => {
		const ws = await insertWorkspace();
		const controller = new FakeControllerClient();
		const { logger } = collectingLogger();
		let minute = 0;
		const tick = createGuard({
			db: tdb.db,
			controller,
			logger,
			now: () => new Date(T0 + minute * 60_000),
		});
		for (; minute <= 31; minute++) {
			controller.usageResult = [
				{
					name: "portikus-seed-builder",
					cpuUsageNs: minute * 4 * MINUTE_NS,
					bootMarker: 1,
					cpuLimit: 4,
					memoryBytes: 6 * GiB,
					memoryLimitBytes: 6 * GiB,
					cpuAllowance: null,
					rxBytes: 0,
					txBytes: 0,
				},
			];
			await tick();
		}
		expect(controller.calls.filter((c) => c.method !== "usage")).toEqual([]);
		expect(await sampleCount(ws.id)).toBe(0);
		const all = await tdb.db
			.selectFrom("workspace_usage_samples")
			.select("id")
			.execute();
		expect(all).toEqual([]);
	},
);

test.skipIf(skip)("a workspace at 79% is not throttled", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, busy: () => 0.79 });
	await h.tick();
	await h.steps(45);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
	expect(h.allowanceCalls()).toHaveLength(0);
});

test.skipIf(skip)(
	"pausing one minute in every 29 does not dodge the average",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({
			instance: ws.instance,
			busy: (minute) => (minute % 29 === 28 ? 0 : 1),
		});
		await h.tick();
		await h.steps(30);
		expect((await row(ws.id)).cpu_throttle).toMatchObject({ allowance: "100ms/100ms" });
	},
);

test.skipIf(skip)("a threshold of 100 never throttles", async () => {
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ cpuThresholdPercent: 100 }),
	});
	const h = harness({ instance: ws.instance, busy: () => 1 });
	await h.tick();
	await h.steps(35);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
});

test.skipIf(skip)("workspace overrides set the window and the share", async () => {
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ windowMinutes: 5, throttleSharePercent: 50 }),
	});
	const h = harness({ instance: ws.instance, busy: () => 1 });
	await h.tick();
	await h.steps(4);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
	await h.step();
	expect((await row(ws.id)).cpu_throttle).toMatchObject({
		windowMinutes: 5,
		sharePercent: 50,
		allowance: "200ms/100ms",
	});
});

// Usage is remembered across restarts.
test.skipIf(skip)(
	"stopping for a minute in every 26 still averages above the threshold",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 1 });
		await h.tick();
		await h.steps(25);
		h.stopFor(1);
		await h.steps(3);
		// 28 minutes since the first sample: not yet a full window.
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		await h.step();
		// 29 busy minutes out of 30, and the minute before the restart is assumed busy.
		expect((await row(ws.id)).cpu_throttle).toMatchObject({
			averagePercent: 100,
			allowance: "100ms/100ms",
		});
		for (let cycle = 0; cycle < 3; cycle++) {
			await h.steps(21);
			h.stopFor(1);
			await h.steps(4);
		}
		expect((await audits(ws.id)).map((a) => a.action)).toEqual([
			"workspace.cpu_throttled",
		]);
	},
);

// Each restart counts up to one minute as full use, so stay a little further below.
test.skipIf(skip)("a steady 75% is not throttled across restarts", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, busy: () => 0.75 });
	await h.tick();
	for (let cycle = 0; cycle < 4; cycle++) {
		await h.steps(25);
		h.stopFor(1);
	}
	await h.steps(25);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
	expect(await audits(ws.id)).toEqual([]);
});

// A reboot from inside the workspace zeroes the counter (security review, SPEC.md 19.4).
test.skipIf(skip)(
	"a reboot loop at about 90% real use is throttled at the first full window",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 0 });
		await h.tick();
		// Each minute burns all 4 CPUs for 55 s, reboots, and the tick sees 5 s of use.
		for (let i = 0; i < 29; i++) await h.rebootStep(5 * 4 * 1e9);
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		await h.rebootStep(5 * 4 * 1e9);
		expect((await row(ws.id)).cpu_throttle).not.toBeNull();
	},
);

test.skipIf(skip)(
	"a counter drop with an unchanged boot marker still counts as a restart",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 1 });
		await h.tick();
		// A busy minute, then a restart that reuses the marker; a negative delta would pull the average down.
		for (let i = 0; i < 15; i++) {
			await h.step();
			await h.rebootStep(5 * 4 * 1e9, true);
		}
		expect((await row(ws.id)).cpu_throttle?.averagePercent).toBeGreaterThanOrEqual(100);
	},
);

// The CPU sum and the memory judgement share latestRun's reboot rule (ADR 0089).
test.skipIf(skip)(
	"a reboot seen only in the byte counter going down still counts as a restart",
	async () => {
		await tdb.db
			.updateTable("settings")
			.set({ cpu_guard_threshold_percent: 30 })
			.execute();
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 0 });
		await h.tick();
		// The marker stays and the CPU counter never goes down; only eth0's counter resets.
		for (let i = 1; i <= 16; i++) {
			await h.step();
			await h.rebootStep(i * 1e9, true);
		}
		expect((await row(ws.id)).cpu_throttle).not.toBeNull();
	},
);

test.skipIf(skip)("an honest restart in a quiet window is not throttled", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, busy: () => 0.1 });
	await h.tick();
	await h.steps(15);
	h.stopFor(5);
	await h.steps(40);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
	expect(await audits(ws.id)).toEqual([]);
});

test.skipIf(skip)("a throttled workspace that restarts starts fresh", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, busy: () => 1 });
	await h.tick();
	await h.steps(30);
	const throttle = (await row(ws.id)).cpu_throttle;
	expect(throttle).not.toBeNull();

	// What the stop does (reconcile.ts clearGuardAtStop, ADR 0032).
	await tdb.db
		.updateTable("workspaces")
		.set({ cpu_throttle: null })
		.where("id", "=", ws.id)
		.execute();
	await tdb.db
		.deleteFrom("workspace_usage_samples")
		.where("workspace_id", "=", ws.id)
		.where("observed_at", "<=", new Date(throttle?.at ?? 0))
		.execute();
	h.stopFor(1);
	await h.steps(30);
	// The first sample after the restart is not yet a window old.
	expect((await row(ws.id)).cpu_throttle).toBeNull();
	await h.steps(2);
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
});

test.skipIf(skip)(
	"a workspace that stops between the read and the judgement is neither throttled nor flagged",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 1, memory: () => 0.99 });
		await h.tick();
		await h.steps(29);
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		// Memory was flagged at half a window; clear it so this tick judges both again.
		await tdb.db
			.updateTable("workspaces")
			.set({ memory_flag: null })
			.where("id", "=", ws.id)
			.execute();
		await tdb.db.deleteFrom("audit_events").where("target", "=", ws.id).execute();
		// Storing the sample happens after the guard read the row as running.
		await sql`create function guard_test_stop() returns trigger language plpgsql as $$
			begin
				update workspaces set state = 'stopped' where id = new.workspace_id;
				return new;
			end $$`.execute(tdb.db);
		await sql`create trigger guard_test_stop after insert on workspace_usage_samples
			for each row execute function guard_test_stop()`.execute(tdb.db);
		try {
			await h.step();
		} finally {
			await sql`drop trigger guard_test_stop on workspace_usage_samples`.execute(
				tdb.db,
			);
			await sql`drop function guard_test_stop()`.execute(tdb.db);
		}
		expect(await row(ws.id)).toEqual({ cpu_throttle: null, memory_flag: null });
		expect(await audits(ws.id)).toEqual([]);
	},
);

test.skipIf(skip)(
	"a worker restart and a controller that lost the allowance both end with it set",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 1 });
		await h.tick();
		await h.steps(30);
		expect(h.allowance).toBe("100ms/100ms");

		h.restartWorker();
		h.allowance = null;
		await h.step();
		expect(h.allowance).toBe("100ms/100ms");
		expect(h.allowanceCalls()).toHaveLength(2);
		// Still one throttle audit row.
		expect((await audits(ws.id)).map((a) => a.action)).toEqual([
			"workspace.cpu_throttled",
		]);
	},
);

test.skipIf(skip)("a lift in the database removes the allowance", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, busy: () => 1 });
	await h.tick();
	await h.steps(30);
	expect(h.allowance).toBe("100ms/100ms");

	// What the administrator's lift does (ADR 0032).
	await tdb.db
		.updateTable("workspaces")
		.set({ cpu_throttle: null })
		.where("id", "=", ws.id)
		.execute();
	await tdb.db
		.deleteFrom("workspace_usage_samples")
		.where("workspace_id", "=", ws.id)
		.execute();
	await h.step();
	expect(h.allowance).toBeNull();
	expect(h.allowanceCalls().at(-1)?.args).toEqual([ws.instance, null]);
	// A full new window before it can be throttled again.
	await h.steps(29);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
	await h.step();
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
});

test.skipIf(skip)(
	"an unthrottled workspace carrying an allowance loses it",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance });
		h.allowance = "50ms/100ms";
		await h.tick();
		expect(h.allowance).toBeNull();
	},
);

test.skipIf(skip)("a controller failure is audited once and retried", async () => {
	const ws = await insertWorkspace();
	const h = harness({ instance: ws.instance, busy: () => 1 });
	h.controller.setCpuAllowanceError = FakeControllerClient.error("INCUS_UNAVAILABLE");
	await h.tick();
	await h.steps(33);
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
	expect(h.allowanceCalls()).toHaveLength(4);
	expect(h.allowance).toBeNull();
	const failed = (await audits(ws.id)).filter(
		(a) => a.action === "workspace.cpu_throttle_failed",
	);
	expect(failed).toEqual([
		{
			actor: "worker",
			action: "workspace.cpu_throttle_failed",
			result: "failed",
			metadata: { errorCode: "INCUS_UNAVAILABLE", allowance: "100ms/100ms" },
		},
	]);

	h.controller.setCpuAllowanceError = null;
	await h.step();
	expect(h.allowance).toBe("100ms/100ms");
});

test.skipIf(skip)("a failed usage read changes nothing", async () => {
	const ws = await insertWorkspace();
	const controller = new FakeControllerClient();
	controller.usageResult = FakeControllerClient.error("INCUS_UNAVAILABLE");
	const { logger } = collectingLogger();
	await createGuard({ db: tdb.db, controller, logger })();
	expect(await sampleCount(ws.id)).toBe(0);
});

test.skipIf(skip)("the usage read is asked with a 20 second budget", async () => {
	const controller = new FakeControllerClient();
	const { logger } = collectingLogger();
	await createGuard({ db: tdb.db, controller, logger })();
	expect(controller.calls.find((c) => c.method === "usage")?.args).toEqual([20_000]);
});

test.skipIf(skip)("memory above 90% is flagged; 89% is not", async () => {
	const high = await insertWorkspace();
	const h = harness({ instance: high.instance, memory: () => 0.91 });
	await h.tick();
	await h.steps(13);
	expect((await row(high.id)).memory_flag).toBeNull();
	await h.step();
	expect((await row(high.id)).memory_flag).toMatchObject({
		averagePercent: 91,
		thresholdPercent: 90,
		windowMinutes: 30,
	});
	await h.steps(5);
	expect((await audits(high.id)).map((a) => [a.action, a.metadata])).toEqual([
		[
			"workspace.memory_flagged",
			{ averagePercent: 91, thresholdPercent: 90, windowMinutes: 30 },
		],
	]);
	// Memory is never throttled.
	expect(h.allowanceCalls()).toHaveLength(0);

	const low = await insertWorkspace();
	const l = harness({ instance: low.instance, memory: () => 0.89 });
	await l.tick();
	await l.steps(40);
	expect((await row(low.id)).memory_flag).toBeNull();
});

// Memory is judged per run; CPU across runs (SPEC.md 19.4).
test.skipIf(skip)(
	"memory is judged per run while CPU is judged across the restart",
	async () => {
		const ws = await insertWorkspace();
		let mem = 0.99;
		const h = harness({ instance: ws.instance, busy: () => 1, memory: () => mem });
		await h.tick();
		await h.steps(20);
		expect((await row(ws.id)).memory_flag).not.toBeNull();
		// A stop clears the flag, as reconcile does, and keeps the samples.
		await tdb.db
			.updateTable("workspaces")
			.set({ memory_flag: null })
			.where("id", "=", ws.id)
			.execute();
		h.stopFor(1);
		mem = 0.1;
		await h.step();
		expect((await row(ws.id)).memory_flag).toBeNull();
		await h.steps(5);
		expect((await row(ws.id)).memory_flag).toBeNull();
		// CPU still counts the minutes before the stop and throttles at the window.
		await h.steps(2);
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		await h.steps(2);
		expect((await row(ws.id)).cpu_throttle).not.toBeNull();
		// Memory high again, once the window holds only this run's high samples, is flagged.
		mem = 0.99;
		await h.steps(30);
		expect((await row(ws.id)).memory_flag).not.toBeNull();
	},
);

test.skipIf(skip)(
	"memory is not judged with fewer than half the window's samples",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, memory: () => 0.99 });
		await h.tick();
		await h.steps(13);
		expect(await sampleCount(ws.id)).toBe(14);
		expect((await row(ws.id)).memory_flag).toBeNull();
	},
);

test.skipIf(skip)(
	"stopped workspaces are not sampled and old samples are pruned",
	async () => {
		const stopped = await insertWorkspace({
			state: "stopped",
			desired_state: "stopped",
		});
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance });
		await tdb.db
			.insertInto("workspace_usage_samples")
			.values({
				workspace_id: ws.id,
				observed_at: new Date(
					T0 - (SAMPLE_RETENTION_MINUTES + 1) * 60_000,
				).toISOString(),
				cpu_usage_ns: 0,
				cpu_limit: 4,
				memory_bytes: 0,
				memory_limit_bytes: GiB,
			})
			.execute();
		await h.tick();
		expect(await sampleCount(ws.id)).toBe(1);
		expect(await sampleCount(stopped.id)).toBe(0);
		// The old sample was pruned; the new one is from now.
		const kept = await tdb.db
			.selectFrom("workspace_usage_samples")
			.select("observed_at")
			.where("workspace_id", "=", ws.id)
			.executeTakeFirstOrThrow();
		expect(kept.observed_at.getTime()).toBe(T0);
	},
);

// Automatic throttle lift: busy until minute 5, then `quiet` of the four CPUs.
function liftHarness(instance: string, quiet: number) {
	return harness({ instance, busy: (minute) => (minute < 5 ? 1 : quiet) });
}

async function throttledAtMinute5(id: string, h: ReturnType<typeof harness>) {
	await h.tick();
	await h.steps(5);
	const throttle = (await row(id)).cpu_throttle;
	expect(throttle).toMatchObject({ at: h.now().toISOString() });
	expect(h.allowance).toBe("100ms/100ms");
}

test.skipIf(skip)(
	"a throttle lifts after five quiet minutes past it, not before",
	async () => {
		const ws = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5 }),
		});
		const h = liftHarness(ws.instance, 0.05);
		await throttledAtMinute5(ws.id, h);
		const samplesBefore = await sampleCount(ws.id);

		// Minute 10: five quiet minutes, but no sample after the throttle is five minutes old.
		await h.steps(5);
		expect((await row(ws.id)).cpu_throttle).not.toBeNull();
		expect(h.allowance).toBe("100ms/100ms");

		await h.step();
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		// The same tick removes the allowance.
		expect(h.allowance).toBeNull();
		expect(h.allowanceCalls().map((c) => c.args)).toEqual([
			[ws.instance, "100ms/100ms"],
			[ws.instance, null],
		]);
		const rows = await audits(ws.id);
		expect(rows.map((a) => a.action)).toEqual([
			"workspace.cpu_throttled",
			"workspace.cpu_throttle_lifted",
		]);
		expect(rows[1]).toMatchObject({
			actor: "worker",
			result: "ok",
			metadata: { reason: "idle", averagePercent: 5 },
		});
		// One notification for the owner, with no page open (SPEC.md 19.4).
		const notes = await tdb.db
			.selectFrom("notifications")
			.innerJoin("workspaces", "workspaces.owner_user_id", "notifications.user_id")
			.select(["notifications.tone", "notifications.title"])
			.where("workspaces.id", "=", ws.id)
			.execute();
		expect(notes).toEqual([{ tone: "success", title: THROTTLE_LIFTED_TITLE }]);
		// Samples up to and including the throttle's go; the six after it stay.
		expect(samplesBefore).toBe(6);
		expect(await sampleCount(ws.id)).toBe(6);
		const oldest = await tdb.db
			.selectFrom("workspace_usage_samples")
			.select(({ fn }) => fn.min("observed_at").as("first"))
			.where("workspace_id", "=", ws.id)
			.executeTakeFirstOrThrow();
		expect(new Date(oldest.first as Date).getTime()).toBe(T0 + 6 * 60_000);

		// Staying quiet does not throttle again.
		await h.steps(10);
		expect((await row(ws.id)).cpu_throttle).toBeNull();
	},
);

test.skipIf(skip)(
	"a quiet average exactly at the lift percent does not lift",
	async () => {
		const ws = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5 }),
		});
		const h = liftHarness(ws.instance, 0.1);
		await throttledAtMinute5(ws.id, h);
		await h.steps(10);
		expect((await row(ws.id)).cpu_throttle).not.toBeNull();
		expect(h.allowance).toBe("100ms/100ms");
	},
);

test.skipIf(skip)(
	"a workspace busy at its small throttle share does not lift",
	async () => {
		const ws = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5, throttleSharePercent: 10 }),
		});
		// 9% is under the 10% quiet percent but not under half the 10% share.
		const h = liftHarness(ws.instance, 0.09);
		await h.tick();
		await h.steps(5);
		expect((await row(ws.id)).cpu_throttle).toMatchObject({ sharePercent: 10 });
		await h.steps(15);
		expect((await row(ws.id)).cpu_throttle).not.toBeNull();
		expect((await audits(ws.id)).map((a) => a.action)).toEqual([
			"workspace.cpu_throttled",
		]);
	},
);

test.skipIf(skip)("a restart inside the lift window counts as full use", async () => {
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ windowMinutes: 5 }),
	});
	const h = liftHarness(ws.instance, 0);
	await throttledAtMinute5(ws.id, h);
	await h.steps(3);
	await h.rebootStep(0);
	// Minutes 10 and 11 would lift a quiet workspace; the restart's minute is 20% of five.
	await h.steps(2);
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
	// Once the restart is out of the window it lifts.
	await h.steps(3);
	expect((await row(ws.id)).cpu_throttle).toBeNull();
});

test.skipIf(skip)("a lift percent of 0 never lifts", async () => {
	await tdb.db.updateTable("settings").set({ cpu_idle_lift_percent: 0 }).execute();
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ windowMinutes: 5 }),
	});
	const h = liftHarness(ws.instance, 0);
	await throttledAtMinute5(ws.id, h);
	await h.steps(20);
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
	expect((await audits(ws.id)).map((a) => a.action)).toEqual([
		"workspace.cpu_throttled",
	]);
});

test.skipIf(skip)("the lift minutes setting sets the quiet spell", async () => {
	await tdb.db.updateTable("settings").set({ cpu_idle_lift_minutes: 2 }).execute();
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ windowMinutes: 5 }),
	});
	const h = liftHarness(ws.instance, 0);
	await throttledAtMinute5(ws.id, h);
	await h.steps(2);
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
	await h.step();
	expect((await row(ws.id)).cpu_throttle).toBeNull();
});

test.skipIf(skip)("no sample after the throttle means no lift decision", async () => {
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ windowMinutes: 5 }),
	});
	const h = liftHarness(ws.instance, 0);
	await throttledAtMinute5(ws.id, h);
	// Stopped for a while with its throttle kept (as if the stop cleanup had not run yet).
	h.stopFor(30);
	await h.tick();
	expect((await row(ws.id)).cpu_throttle).not.toBeNull();
});

// Throttle hold (SPEC.md §19.4): throttles at 10:00 and 13:00, the next one at 16:00 is held.
const HOLD_T = (hhmm: string) => new Date(`2026-09-25T${hhmm}:00.000Z`).toISOString();

async function holdAudits(id: string) {
	return (await audits(id)).filter((a) => a.action === "workspace.cpu_throttle_held");
}

async function adminNotifications() {
	return tdb.db
		.selectFrom("notifications")
		.select(["user_id", "tone", "title", "body"])
		.execute();
}

test.skipIf(skip)(
	"the third throttle within the hold window is held, audited, and every enabled administrator is told once",
	async () => {
		const admin = await insertTestUser(tdb.db, { role: "administrator" });
		const other = await insertTestUser(tdb.db, { role: "administrator" });
		await insertTestUser(tdb.db, {
			role: "administrator",
			disabled_at: new Date().toISOString(),
		});
		const ws = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5 }),
			cpu_throttle_recent: [HOLD_T("02:00"), HOLD_T("06:00")],
		});
		const h = liftHarness(ws.instance, 0.3);
		await throttledAtMinute5(ws.id, h);
		const throttle = (await row(ws.id)).cpu_throttle;
		expect(throttle?.held).toEqual({ count: 3, hours: 24 });
		expect(await holdAudits(ws.id)).toEqual([
			{
				actor: "worker",
				action: "workspace.cpu_throttle_held",
				result: "ok",
				metadata: { count: 3, hours: 24 },
			},
		]);
		const notes = await adminNotifications();
		expect(notes.map((n) => n.user_id).sort()).toEqual([admin, other].sort());
		expect(notes[0]).toMatchObject({
			tone: "warning",
			title: "A student's workspace stays slowed after a restart",
			body: expect.stringContaining("slowed 3 times in the last 24 hours"),
		});
		// The alert text goes to the model for an explanation, so it names no person.
		for (const note of notes) {
			expect(`${note.title} ${note.body}`).not.toContain("Test User");
			expect(note.body).toContain("Health tab");
		}
		const recent = await tdb.db
			.selectFrom("workspaces")
			.select("cpu_throttle_recent")
			.where("id", "=", ws.id)
			.executeTakeFirstOrThrow();
		expect(recent.cpu_throttle_recent.map((t) => t.toISOString())).toEqual([
			HOLD_T("02:00"),
			HOLD_T("06:00"),
			h.now().toISOString(),
		]);

		// Staying busy under the throttle neither re-holds nor notifies again.
		await h.steps(10);
		expect(await holdAudits(ws.id)).toHaveLength(1);
		expect(await adminNotifications()).toHaveLength(2);
	},
);

test.skipIf(skip)("throttles older than the hold window do not count", async () => {
	await insertTestUser(tdb.db, { role: "administrator" });
	const ws = await insertWorkspace({
		guard_config: JSON.stringify({ windowMinutes: 5 }),
		// 12:00 on the 24th is more than 24 hours before 12:05 on the 25th.
		cpu_throttle_recent: [
			new Date("2026-09-24T12:00:00.000Z").toISOString(),
			HOLD_T("06:00"),
		],
	});
	const h = liftHarness(ws.instance, 0.3);
	await throttledAtMinute5(ws.id, h);
	expect((await row(ws.id)).cpu_throttle?.held).toBeUndefined();
	expect(await holdAudits(ws.id)).toEqual([]);
	expect(await adminNotifications()).toEqual([]);
	const recent = await tdb.db
		.selectFrom("workspaces")
		.select("cpu_throttle_recent")
		.where("id", "=", ws.id)
		.executeTakeFirstOrThrow();
	expect(recent.cpu_throttle_recent).toHaveLength(2);
});

test.skipIf(skip)(
	"the hold settings decide the count and the window; 0 turns it off",
	async () => {
		await tdb.db
			.updateTable("settings")
			.set({ cpu_throttle_hold_after: 2, cpu_throttle_hold_hours: 2 })
			.execute();
		const held = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5 }),
			cpu_throttle_recent: [HOLD_T("10:30")],
		});
		const h = liftHarness(held.instance, 0.3);
		await throttledAtMinute5(held.id, h);
		expect((await row(held.id)).cpu_throttle?.held).toEqual({ count: 2, hours: 2 });

		await tdb.db.updateTable("settings").set({ cpu_throttle_hold_after: 0 }).execute();
		const off = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5 }),
			cpu_throttle_recent: [HOLD_T("11:00"), HOLD_T("11:30")],
		});
		const h2 = liftHarness(off.instance, 0.3);
		await throttledAtMinute5(off.id, h2);
		expect((await row(off.id)).cpu_throttle?.held).toBeUndefined();
	},
);

test.skipIf(skip)(
	"a held throttle still lifts once the workspace is quiet",
	async () => {
		const ws = await insertWorkspace({
			guard_config: JSON.stringify({ windowMinutes: 5 }),
			cpu_throttle_recent: [HOLD_T("02:00"), HOLD_T("06:00")],
		});
		const h = liftHarness(ws.instance, 0.05);
		await throttledAtMinute5(ws.id, h);
		expect((await row(ws.id)).cpu_throttle?.held).toBeDefined();
		await h.steps(6);
		expect((await row(ws.id)).cpu_throttle).toBeNull();
		expect(h.allowance).toBeNull();
	},
);

test.skipIf(skip)(
	"a second failure of the same allowance writes no audit row, and the write is tried again",
	async () => {
		const ws = await insertWorkspace();
		const h = harness({ instance: ws.instance, busy: () => 1 });
		h.controller.setCpuAllowanceError = FakeControllerClient.error("INCUS_UNAVAILABLE");
		await h.tick();
		await h.steps(33);
		const calls = h.allowanceCalls().length;
		const failed = () =>
			audits(ws.id).then((rows) =>
				rows.filter((a) => a.action === "workspace.cpu_throttle_failed"),
			);
		expect(await failed()).toHaveLength(1);

		h.controller.setCpuAllowanceError = FakeControllerClient.error("TIMEOUT");
		await h.step();
		expect(h.allowanceCalls()).toHaveLength(calls + 1);
		expect(await failed()).toHaveLength(1);
	},
);
