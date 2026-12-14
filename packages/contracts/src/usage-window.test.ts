import { describe, expect, test } from "vitest";
import {
	latestRun,
	newRunBetween,
	type UsageSample,
	usageOverWindow,
} from "./usage-window.js";
import { NetworkThrottle } from "./workspace.js";

const T0 = Date.parse("2026-12-13T10:00:00.000Z");
const MBIT = 1e6 / 8;

/**
 * One sample a minute: `i` minutes after T0, `cpuSeconds` of CPU used since
 * boot, and `rxMbit`/`txMbit` worth of one-second transfers since boot.
 */
function sample(
	i: number,
	over: Partial<UsageSample> & { cpuSeconds?: number; rx?: number; tx?: number } = {},
): UsageSample {
	const { cpuSeconds = 0, rx = 0, tx = 0, ...rest } = over;
	return {
		observedAt: new Date(T0 + i * 60_000),
		bootMarker: "100",
		cpuUsageNs: BigInt(Math.round(cpuSeconds * 1e9)),
		cpuLimit: 2,
		rxBytes: BigInt(Math.round(rx * MBIT)),
		txBytes: BigInt(Math.round(tx * MBIT)),
		...rest,
	};
}

/** A steady run from minute `from` to `to`: half of one CPU, 8 Mbit/s down, 2 Mbit/s up. */
function steady(from: number, to: number, boot = "100"): UsageSample[] {
	const out: UsageSample[] = [];
	for (let i = from; i <= to; i++) {
		const t = (i - from) * 60;
		out.push(
			sample(i, { bootMarker: boot, cpuSeconds: t * 0.5, rx: t * 8, tx: t * 2 }),
		);
	}
	return out;
}

const at = (minute: number) => new Date(T0 + minute * 60_000);

describe("usageOverWindow", () => {
	test("a full window gives CPU percent of the limit and Mbit/s each way", () => {
		const w = usageOverWindow(steady(0, 20), at(20), 5);
		expect(w).not.toBeNull();
		expect(w?.short).toBe(false);
		expect(w?.seconds).toBe(300);
		expect(w?.cpuPercent).toBeCloseTo(25);
		expect(w?.downMbit).toBeCloseTo(8);
		expect(w?.upMbit).toBeCloseTo(2);
	});

	// Samples come a little over a minute apart, so `at` can fall a minute past the newest.
	test("a 1-minute window has figures for samples 61 seconds apart, whenever `at` falls", () => {
		const samples = [0, 61, 122].map((s) => ({
			...sample(0, { cpuSeconds: s * 0.5, rx: s * 8, tx: s * 2 }),
			observedAt: new Date(T0 + s * 1000),
		}));
		for (const after of [5, 62, 110]) {
			const w = usageOverWindow(samples, new Date(T0 + (122 + after) * 1000), 1);
			expect(w, `at ${after} s after the newest`).not.toBeNull();
			expect(w?.seconds).toBe(61);
			expect(w?.short).toBe(false);
			expect(w?.cpuPercent).toBeCloseTo(25);
			expect(w?.downMbit).toBeCloseTo(8);
		}
	});

	test("a restart inside the window counts only the new run, marked short", () => {
		const samples = [...steady(0, 10, "100"), ...steady(11, 14, "200")];
		const w = usageOverWindow(samples, at(14), 5);
		expect(w?.short).toBe(true);
		expect(w?.seconds).toBe(180);
		expect(w?.downMbit).toBeCloseTo(8);
	});

	test("a byte counter going down starts a new run even with the same boot marker", () => {
		const first = steady(0, 10);
		const second = steady(11, 14).map((s) => ({
			...s,
			cpuUsageNs: s.cpuUsageNs + 10n ** 15n,
		}));
		const w = usageOverWindow([...first, ...second], at(14), 5);
		expect(w?.short).toBe(true);
		expect(w?.seconds).toBe(180);
	});

	test("a gap of more than two sample intervals is a stop and start", () => {
		const samples = [
			...steady(0, 5),
			...steady(9, 12).map((s) => ({
				...s,
				cpuUsageNs: s.cpuUsageNs + 10n ** 14n,
				rxBytes: (s.rxBytes ?? 0n) + 10n ** 12n,
				txBytes: (s.txBytes ?? 0n) + 10n ** 12n,
			})),
		];
		const w = usageOverWindow(samples, at(12), 15);
		expect(w?.short).toBe(true);
		expect(w?.seconds).toBe(180);
		expect(w?.downMbit).toBeCloseTo(8);
	});

	test("a stopped workspace has no figures", () => {
		expect(usageOverWindow(steady(0, 10), at(13), 5)).toBeNull();
	});

	test("one sample is not enough", () => {
		expect(usageOverWindow(steady(0, 0), at(0), 5)).toBeNull();
		expect(usageOverWindow([], at(0), 5)).toBeNull();
	});

	test("samples after `at` are left out", () => {
		const w = usageOverWindow(steady(0, 30), at(20), 5);
		expect(w?.seconds).toBe(300);
	});

	test("samples without byte counters give CPU but no network figures", () => {
		const samples = steady(0, 6).map((s) => ({ ...s, rxBytes: null, txBytes: null }));
		const w = usageOverWindow(samples, at(6), 5);
		expect(w?.cpuPercent).toBeCloseTo(25);
		expect(w?.downMbit).toBeNull();
		expect(w?.upMbit).toBeNull();
	});

	test("CPU percent stays within 0 to 100", () => {
		const samples = [sample(0), sample(1, { cpuSeconds: 1000 })];
		expect(usageOverWindow(samples, at(1), 1)?.cpuPercent).toBe(100);
	});
});

describe("latestRun", () => {
	test("keeps everything when there is no restart", () => {
		expect(latestRun(steady(0, 4))).toHaveLength(5);
	});

	test("starts at the sample after the last restart", () => {
		const run = latestRun([...steady(0, 3, "1"), ...steady(4, 6, "2")]);
		expect(run.map((s) => s.bootMarker)).toEqual(["2", "2", "2"]);
	});
});

describe("newRunBetween", () => {
	test("a new boot, the CPU counter or a byte counter going down is a new run", () => {
		const prev = sample(0, { cpuSeconds: 10, rx: 10, tx: 10 });
		expect(newRunBetween(prev, sample(1, { cpuSeconds: 11, rx: 11, tx: 11 }))).toBe(
			false,
		);
		expect(newRunBetween(prev, sample(1, { cpuSeconds: 11, bootMarker: "101" }))).toBe(
			true,
		);
		expect(newRunBetween(prev, sample(1, { cpuSeconds: 9, rx: 11, tx: 11 }))).toBe(
			true,
		);
		expect(newRunBetween(prev, sample(1, { cpuSeconds: 11, rx: 1, tx: 11 }))).toBe(
			true,
		);
		expect(newRunBetween(prev, sample(1, { cpuSeconds: 11, rx: 11, tx: 1 }))).toBe(
			true,
		);
	});

	test("a gap with no samples is not a new run here, though latestRun splits on it", () => {
		const prev = sample(0, { cpuSeconds: 10 });
		const cur = sample(10, { cpuSeconds: 20 });
		expect(newRunBetween(prev, cur)).toBe(false);
		expect(latestRun([prev, cur])).toEqual([cur]);
	});
});

describe("NetworkThrottle", () => {
	const direction = { averageMbit: 9, thresholdMbit: 5, rateMbit: 2 };
	const at = "2026-12-13T10:00:00.000Z";
	test("a direction carries its own trip time; older rows without one still parse", () => {
		expect(
			NetworkThrottle.parse({
				at,
				windowMinutes: 15,
				up: direction,
				down: { ...direction, at: "2026-12-13T10:20:00.000Z" },
			}).down?.at,
		).toBe("2026-12-13T10:20:00.000Z");
		expect(
			NetworkThrottle.safeParse({
				at,
				windowMinutes: 15,
				up: { ...direction, at: "soon" },
				down: null,
			}).success,
		).toBe(false);
	});
});
