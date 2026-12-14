import { HEALTH_SAMPLE_SECONDS } from "@portikus/config";
import {
	type HealthReport,
	type HealthShapingClass,
	ShapingStatus,
} from "@portikus/contracts";

/** Two readings further apart than this are not one run of samples. */
const MAX_GAP_MS = 2 * HEALTH_SAMPLE_SECONDS * 1000;

/** Mbit/s sent between two readings of one class, or null when they cannot be compared. */
function usedMbit(
	now: { sentBytes: number; at: number },
	before: { sentBytes: number; at: number } | undefined,
): number | null {
	if (!before) return null;
	const elapsed = now.at - before.at;
	if (elapsed <= 0 || elapsed > MAX_GAP_MS || now.sentBytes < before.sentBytes) {
		return null;
	}
	return ((now.sentBytes - before.sentBytes) * 8) / (elapsed / 1000) / 1e6;
}

/**
 * The shaping lines of the Health report from the newest samples' status
 * (newest first, as the host stored them). The status file refreshes about
 * as often as the worker samples, so two samples can carry one reading; the
 * delta is taken against the newest earlier reading. Null when the newest
 * sample has no shaping.
 */
export function shapingReport(stored: readonly unknown[]): HealthReport["shaping"] {
	const readings = stored.map((value) => ShapingStatus.safeParse(value));
	const newest = readings[0]?.success ? readings[0].data : null;
	if (!newest) return null;
	const at = Date.parse(newest.observedAt);
	const before = readings
		.slice(1)
		.flatMap((r) => (r.success ? [r.data] : []))
		.find((r) => Date.parse(r.observedAt) < at);
	const line = (cls: "workspaces" | "tunnel"): HealthShapingClass | null => {
		const now = newest.classes[cls];
		if (!now) return null;
		const earlier = before?.classes[cls];
		return {
			rateMbit: now.rateMbit,
			usedMbit: usedMbit(
				{ sentBytes: now.sentBytes, at },
				earlier && before
					? { sentBytes: earlier.sentBytes, at: Date.parse(before.observedAt) }
					: undefined,
			),
		};
	};
	return { workspaces: line("workspaces"), tunnel: line("tunnel") };
}
