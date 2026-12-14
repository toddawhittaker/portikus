import { newRunBetween, type UsageSample } from "@portikus/contracts";

/** A stored usage sample as the shared usage maths reads it (ADR 0089). */
export function usageSampleOf(row: {
	observed_at: Date;
	cpu_usage_ns: string;
	boot_marker: string | null;
	cpu_limit: number;
	rx_bytes: string | null;
	tx_bytes: string | null;
}): UsageSample {
	return {
		observedAt: row.observed_at,
		bootMarker: row.boot_marker,
		cpuUsageNs: BigInt(row.cpu_usage_ns),
		cpuLimit: row.cpu_limit,
		rxBytes: row.rx_bytes === null ? null : BigInt(row.rx_bytes),
		txBytes: row.tx_bytes === null ? null : BigInt(row.tx_bytes),
	};
}

/** Bytes moved between two samples: the delta, or the later counter in full after a reboot. */
function bytesBetween(
	prev: bigint | null,
	cur: bigint | null,
	rebooted: boolean,
): bigint {
	if (cur === null) return 0n;
	if (rebooted) return cur;
	return prev === null ? 0n : cur - prev;
}

/**
 * Average Mbit/s down and up over the `minutes` before `at`, summed across
 * every run in the window, so a reboot from inside cannot hide use (SPEC.md
 * section 19.4, as the CPU guard). After a reboot the new counter counts in
 * full: it holds what moved since the boot. Null when no sample is at or
 * before the window's start, so the window is not yet full, or when the
 * newest sample is the anchor itself.
 */
export function networkOverWindow(
	samples: readonly UsageSample[],
	at: Date,
	minutes: number,
): { downMbit: number; upMbit: number } | null {
	const windowStart = at.getTime() - minutes * 60_000;
	const inRange = samples.filter((s) => s.observedAt <= at);
	let first = -1;
	inRange.forEach((s, i) => {
		if (s.observedAt.getTime() <= windowStart) first = i;
	});
	const anchor = inRange[first];
	const last = inRange.at(-1);
	if (!anchor || !last || anchor === last) return null;
	let rx = 0n;
	let tx = 0n;
	for (let i = first + 1; i < inRange.length; i++) {
		const prev = inRange[i - 1];
		const cur = inRange[i];
		if (!prev || !cur) continue;
		const rebooted = newRunBetween(prev, cur);
		rx += bytesBetween(prev.rxBytes, cur.rxBytes, rebooted);
		tx += bytesBetween(prev.txBytes, cur.txBytes, rebooted);
	}
	const seconds = (last.observedAt.getTime() - anchor.observedAt.getTime()) / 1000;
	return {
		downMbit: (Number(rx) * 8) / seconds / 1e6,
		upMbit: (Number(tx) * 8) / seconds / 1e6,
	};
}
