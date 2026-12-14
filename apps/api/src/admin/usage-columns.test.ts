import { HostSnapshot, type UsageSample } from "@portikus/contracts";
import {
	createTestDb,
	dbDescribe,
	insertTestUser,
	type TestDb,
} from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { loadUsageSamples, workspaceUsage } from "./usage-columns.js";

/** The Users list's usage columns (SPEC.md section 20.1). */

const AT = new Date("2026-09-26T14:20:00.000Z");
const MBIT = 125_000; // bytes in one second at 1 Mbit/s

/** A sample `minutesAgo` before AT; CPU time and bytes grow with `second` since the run began. */
function sample(
	minutesAgo: number,
	cpuSeconds: number,
	extra: Partial<UsageSample> = {},
): UsageSample {
	return {
		observedAt: new Date(AT.getTime() - minutesAgo * 60_000),
		bootMarker: "100",
		cpuUsageNs: BigInt(cpuSeconds * 1e9),
		cpuLimit: 2,
		rxBytes: 0n,
		txBytes: 0n,
		...extra,
	};
}

/** One sample a minute from `from` minutes ago to now, using 30 CPU-seconds and 60 MB down a minute. */
function steady(from: number, boot = "100"): UsageSample[] {
	const out: UsageSample[] = [];
	for (let m = from; m >= 0; m--) {
		const n = from - m;
		out.push(
			sample(m, n * 30, {
				bootMarker: boot,
				rxBytes: BigInt(n * 60_000_000),
				txBytes: BigInt(n * 6_000_000),
			}),
		);
	}
	return out;
}

function host(volumes: unknown) {
	return HostSnapshot.parse({
		observedAt: "2026-09-26T14:19:30.000Z",
		loadAverage: [0, 0, 0],
		cpuCount: 4,
		memory: { usedBytes: 1, totalBytes: 2 },
		pool: { name: "p", usedBytes: 1, totalBytes: 2 },
		profileLimits: { cpu: null, memory: null, processes: null },
		image: { fingerprint: null, serial: null },
		instances: [],
		volumes,
	});
}

const VOLUMES = { rootBytes: 1, homeBytes: 20, dockerBytes: 300, recoveryBytes: 4000 };

test("all three windows come from one run of samples", () => {
	const usage = workspaceUsage(steady(16), null, "ws-a", AT);
	for (const key of ["1", "5", "15"] as const) {
		const window = usage.windows[key];
		expect(window?.short).toBe(false);
		// 30 CPU-seconds a minute on 2 CPUs is 25%.
		expect(window?.cpuPercent).toBeCloseTo(25, 5);
		// 60 MB a minute is 8 Mbit/s down; 6 MB is 0.8 up.
		expect(window?.downMbit).toBeCloseTo(8, 5);
		expect(window?.upMbit).toBeCloseTo(0.8, 5);
	}
	expect(usage.windows["1"]?.seconds).toBe(60);
	expect(usage.windows["15"]?.seconds).toBe(900);
});

test("a restart inside a window leaves only the figures since it, marked short", () => {
	const before = steady(10).slice(0, 7); // 10..4 minutes ago on boot 100
	const after = steady(3, "200"); // 3..0 minutes ago on boot 200, counters from zero
	const usage = workspaceUsage([...before, ...after], null, "ws-a", AT);
	expect(usage.windows["1"]?.short).toBe(false);
	for (const key of ["5", "15"] as const) {
		expect(usage.windows[key]).toMatchObject({ short: true, seconds: 180 });
		expect(usage.windows[key]?.cpuPercent).toBeCloseTo(25, 5);
	}
});

test("a counter that goes down is a restart even when the boot marker is unchanged", () => {
	const dropped = [
		sample(3, 100, { rxBytes: 900n * BigInt(MBIT) }),
		sample(2, 130, { rxBytes: 0n }),
		sample(1, 160, { rxBytes: BigInt(60 * MBIT) }),
		sample(0, 190, { rxBytes: BigInt(120 * MBIT) }),
	];
	const window = workspaceUsage(dropped, null, "ws-a", AT).windows["5"];
	expect(window).toMatchObject({ short: true, seconds: 120 });
	expect(window?.downMbit).toBeCloseTo(1, 5);
});

test("a missing sample longer than two intervals starts a new run", () => {
	const gappy = [...steady(10).slice(0, 4), ...steady(2)]; // none from 7 to 3 minutes ago
	const window = workspaceUsage(gappy, null, "ws-a", AT).windows["15"];
	expect(window).toMatchObject({ short: true, seconds: 120 });
});

test("one missing sample inside the run does not break it", () => {
	const missing = steady(6).filter(
		(s) => s.observedAt.getTime() !== AT.getTime() - 3 * 60_000,
	);
	const window = workspaceUsage(missing, null, "ws-a", AT).windows["5"];
	expect(window?.seconds).toBe(300);
	expect(window?.short).toBe(false);
});

test("a stopped workspace, or one with no samples, has no window", () => {
	const stopped = steady(16).filter(
		(s) => s.observedAt.getTime() < AT.getTime() - 5 * 60_000,
	);
	expect(workspaceUsage(stopped, null, "ws-a", AT).windows).toEqual({
		"1": null,
		"5": null,
		"15": null,
	});
	expect(workspaceUsage([], null, "ws-a", AT).windows["5"]).toBeNull();
	expect(workspaceUsage([sample(0, 1)], null, "ws-a", AT).windows["5"]).toBeNull();
});

test("samples from before the counters were kept give CPU and no network", () => {
	const old = steady(6).map((s) => ({ ...s, rxBytes: null, txBytes: null }));
	const window = workspaceUsage(old, null, "ws-a", AT).windows["5"];
	expect(window?.cpuPercent).toBeCloseTo(25, 5);
	expect(window?.downMbit).toBeNull();
	expect(window?.upMbit).toBeNull();
});

test("storage is the newest host's volumes for the instance, with their total", () => {
	const usage = workspaceUsage([], host({ "ws-a": VOLUMES }), "ws-a", AT);
	expect(usage.storage).toEqual({
		...VOLUMES,
		totalBytes: 4321,
		observedAt: "2026-09-26T14:19:30.000Z",
	});
});

test("storage is null with no host, no volumes figure, no entry for the instance, or no instance", () => {
	expect(workspaceUsage([], null, "ws-a", AT).storage).toBeNull();
	expect(workspaceUsage([], host(null), "ws-a", AT).storage).toBeNull();
	expect(workspaceUsage([], host({ "ws-b": VOLUMES }), "ws-a", AT).storage).toBeNull();
	expect(workspaceUsage([], host({ "ws-a": VOLUMES }), null, AT).storage).toBeNull();
});

dbDescribe("loadUsageSamples (SPEC.md section 20.1)", () => {
	let t: TestDb;

	beforeAll(async () => {
		t = await createTestDb();
	});
	afterAll(async () => {
		await t?.close();
	});
	beforeEach(async () => {
		await t.truncate();
	});

	test("reaches the 15-minute window's start sample when the newest sample is 110 s old", async () => {
		const owner = await insertTestUser(t.db);
		const ws = await t.db
			.insertInto("workspaces")
			.values({ owner_user_id: owner, label: "long-run", state: "running" } as never)
			.returning("id")
			.executeTakeFirstOrThrow();
		// An hour-long run, one sample every 61 s, the newest 110 s before the list loads.
		const newest = AT.getTime() - 110_000;
		for (let k = 0; k < 60; k++) {
			await t.db
				.insertInto("workspace_usage_samples")
				.values({
					workspace_id: ws.id,
					observed_at: new Date(newest - k * 61_000).toISOString(),
					cpu_usage_ns: (60 - k) * 30e9,
					boot_marker: 7,
					cpu_limit: 2,
					memory_bytes: 1,
					memory_limit_bytes: 2,
					rx_bytes: 0,
					tx_bytes: 0,
				} as never)
				.execute();
		}

		const samples = await loadUsageSamples(t.db, AT);
		const usage = workspaceUsage(samples.get(ws.id) ?? [], null, null, AT);

		expect(usage.windows["15"]?.short).toBe(false);
		expect(usage.windows["5"]?.short).toBe(false);
	});
});
