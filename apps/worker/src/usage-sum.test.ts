import type { UsageSample } from "@portikus/contracts";
import { expect, test } from "vitest";
import { networkOverWindow } from "./usage-sum.js";

const T0 = Date.parse("2026-12-13T10:00:00.000Z");
const MB = 1_000_000n / 8n; // bytes in one megabit

function sample(
	minute: number,
	tx: bigint | null,
	boot = "1",
	cpu = BigInt(minute),
): UsageSample {
	return {
		observedAt: new Date(T0 + minute * 60_000),
		bootMarker: boot,
		cpuUsageNs: cpu,
		cpuLimit: 1,
		rxBytes: 0n,
		txBytes: tx,
	};
}

/** No cap, so a reboot adds nothing for the time before it. */
const NO_CAPS = { upMbit: 0, downMbit: 0 };

const at = (minute: number) => new Date(T0 + minute * 60_000);

test("a window with no sample at or before its start is not judged", () => {
	expect(
		networkOverWindow([sample(1, 0n), sample(5, 60n * MB)], at(5), 5, NO_CAPS),
	).toBeNull();
	expect(networkOverWindow([sample(0, 0n)], at(0), 5, NO_CAPS)).toBeNull();
});

test("a gap where nothing was sampled counts the counter's delta across it", () => {
	// One megabit per second for 10 minutes, with no samples in minutes 1 to 9.
	const result = networkOverWindow(
		[sample(0, 0n), sample(10, 600n * MB)],
		at(10),
		10,
		NO_CAPS,
	);
	expect(result?.upMbit).toBeCloseTo(1);
});

test("after a reboot the new counter counts in full", () => {
	const samples = [sample(0, 0n), sample(5, 300n * MB), sample(10, 300n * MB, "2", 0n)];
	expect(networkOverWindow(samples, at(10), 10, NO_CAPS)?.upMbit).toBeCloseTo(1);
});

test("a counter going down is a reboot even with the same marker", () => {
	const samples = [sample(0, 0n), sample(5, 300n * MB), sample(10, 300n * MB - 1n)];
	expect(networkOverWindow(samples, at(10), 10, NO_CAPS)?.upMbit).toBeCloseTo(1);
});

test("a sample without counters adds nothing", () => {
	const samples = [sample(0, null), sample(5, 300n * MB), sample(10, 600n * MB)];
	expect(networkOverWindow(samples, at(10), 10, NO_CAPS)?.upMbit).toBeCloseTo(0.5);
});

// As the CPU guard: the time before a reboot, up to one sample interval, counts at the cap.
test("after a reboot one sample interval counts at the cap in force", () => {
	const samples = [sample(0, 0n), sample(5, 300n * MB), sample(10, 300n * MB, "2", 0n)];
	// 600 Mbit counted, plus 60 s at 10 Mbit/s, over 600 s; download at its own cap of 20.
	const result = networkOverWindow(samples, at(10), 10, { upMbit: 10, downMbit: 20 });
	expect(result?.upMbit).toBeCloseTo(2);
	expect(result?.downMbit).toBeCloseTo(2);
	// A reboot a few seconds after the last sample counts only those seconds.
	const quick = [
		sample(0, 0n),
		{ ...sample(0, 0n, "2"), observedAt: new Date(T0 + 6_000) },
	];
	expect(
		networkOverWindow(quick, new Date(T0 + 6_000), 0.1, { upMbit: 10, downMbit: 0 })
			?.upMbit,
	).toBeCloseTo(10);
});
