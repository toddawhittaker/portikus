import type { NetworkThrottle } from "@portikus/contracts";
import { shortTime } from "../text.js";

type Direction = NonNullable<NetworkThrottle["up"]>;

/** When this direction tripped: its own time, or the throttle's in an older row. */
export function directionAt(throttle: NetworkThrottle, direction: Direction): string {
	return direction.at ?? throttle.at;
}

/** The window this direction was judged over: its own, or the throttle's in an older row. */
export function directionWindow(
	throttle: NetworkThrottle,
	direction: Direction,
): number {
	return direction.windowMinutes ?? throttle.windowMinutes;
}

/**
 * When the slowdown now in force began: the earliest of the directions still
 * slowed, since the throttle's own `at` is the first one to trip and that one
 * may have lifted since.
 */
export function throttledSince(throttle: NetworkThrottle): string {
	const times = [throttle.up, throttle.down]
		.filter((direction) => direction !== null)
		.map((direction) => directionAt(throttle, direction));
	return times.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? throttle.at;
}

const mbit = (n: number) => `${n.toLocaleString("en-US")} Mbit/s`;

/** "slowed to 2 Mbit/s up since Sep 25, 14:02 because it uploaded over 5 Mbit/s for 15 minutes" */
function part(
	throttle: NetworkThrottle,
	direction: Direction,
	way: { to: string; verb: string },
): string {
	return `${mbit(direction.rateMbit)} ${way.to} since ${shortTime(directionAt(throttle, direction))} because it ${way.verb} over ${mbit(direction.thresholdMbit)} for ${directionWindow(throttle, direction)} minutes`;
}

/**
 * What the network guard did and why, in one sentence for the student:
 * "Slowed to 2 Mbit/s up since Sep 25, 14:02 because it uploaded over 5 Mbit/s
 * for 15 minutes". Both directions in one sentence when both tripped, each
 * with its own time and window (ADR 0089).
 */
export function networkThrottleSummary(throttle: NetworkThrottle): string {
	const parts = [
		throttle.up ? part(throttle, throttle.up, { to: "up", verb: "uploaded" }) : null,
		throttle.down
			? part(throttle, throttle.down, { to: "down", verb: "downloaded" })
			: null,
	].filter((item) => item !== null);
	return parts.length === 0 ? "Slowed" : `Slowed to ${parts.join(", and to ")}`;
}
