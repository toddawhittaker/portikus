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

const at = (minute: number) => new Date(T0 + minute * 60_000);

test("a window with no sample at or before its start is not judged", () => {
	expect(networkOverWindow([sample(1, 0n), sample(5, 60n * MB)], at(5), 5)).toBeNull();
	expect(networkOverWindow([sample(0, 0n)], at(0), 5)).toBeNull();
});

test("a gap where nothing was sampled counts the counter's delta across it", () => {
	// One megabit per second for 10 minutes, with no samples in minutes 1 to 9.
	const result = networkOverWindow([sample(0, 0n), sample(10, 600n * MB)], at(10), 10);
	expect(result?.upMbit).toBeCloseTo(1);
});

test("after a reboot the new counter counts in full", () => {
	const samples = [sample(0, 0n), sample(5, 300n * MB), sample(10, 300n * MB, "2", 0n)];
	expect(networkOverWindow(samples, at(10), 10)?.upMbit).toBeCloseTo(1);
});

test("a counter going down is a reboot even with the same marker", () => {
	const samples = [sample(0, 0n), sample(5, 300n * MB), sample(10, 300n * MB - 1n)];
	expect(networkOverWindow(samples, at(10), 10)?.upMbit).toBeCloseTo(1);
});

test("a sample without counters adds nothing", () => {
	const samples = [sample(0, null), sample(5, 300n * MB), sample(10, 600n * MB)];
	expect(networkOverWindow(samples, at(10), 10)?.upMbit).toBeCloseTo(0.5);
});
