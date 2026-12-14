import type { NetworkThrottle } from "@portikus/contracts";

type Direction = NonNullable<NetworkThrottle["up"]>;

const mbit = (n: number) => `${n.toLocaleString("en-US")} Mbit/s`;

/** "slowed to 2 Mbit/s up because it uploaded over 5 Mbit/s for 15 minutes" */
function part(
	throttle: NetworkThrottle,
	direction: Direction,
	way: { to: string; verb: string },
): string {
	return `${mbit(direction.rateMbit)} ${way.to} because it ${way.verb} over ${mbit(direction.thresholdMbit)} for ${throttle.windowMinutes} minutes`;
}

/**
 * What the network guard did and why, in one sentence for the student: "Slowed
 * to 2 Mbit/s up because it uploaded over 5 Mbit/s for 15 minutes". Both
 * directions in one sentence when both tripped (ADR 0089).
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
