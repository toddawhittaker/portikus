/**
 * A clone url or project slug with this marker stands in for a clone, copy
 * or restore that takes long enough for the browser to show progress and to
 * reload part way, as a slow one does behind a proxy's response timeout.
 */
const SLOW_MOTION_MARKER = "slow-motion";
const SLOW_MOTION_MS = 4000;

export async function slowMotionIfMarked(value: string | undefined): Promise<void> {
	if (!(value ?? "").includes(SLOW_MOTION_MARKER)) return;
	await new Promise((resolve) => setTimeout(resolve, SLOW_MOTION_MS));
}

/** The same for a recovery point, kept apart so a slow restore's safety point is not slowed too. */
export async function slowPointIfMarked(slug: string): Promise<void> {
	if (!slug.includes("slow-points")) return;
	await new Promise((resolve) => setTimeout(resolve, SLOW_MOTION_MS));
}

/**
 * A value with `held-<key>` waits until a test releases that key, so a test
 * can keep an operation running for as long as it needs, however slow the
 * machine is. Each release lets one operation go: the one waiting longest,
 * or, when none waits yet, the next one to arrive.
 */
const HELD_MARKER = /held-([A-Za-z0-9-]+)/;
const waiting = new Map<string, Array<() => void>>();
const credits = new Map<string, number>();

export async function holdIfMarked(value: string | undefined): Promise<void> {
	const key = HELD_MARKER.exec(value ?? "")?.[1];
	if (key === undefined) return;
	const credit = credits.get(key) ?? 0;
	if (credit > 0) {
		credits.set(key, credit - 1);
		return;
	}
	await new Promise<void>((resolve) => {
		waiting.set(key, [...(waiting.get(key) ?? []), resolve]);
	});
}

export function releaseHeld(key: string): void {
	const queue = waiting.get(key) ?? [];
	const next = queue.shift();
	if (queue.length === 0) waiting.delete(key);
	if (next) next();
	else credits.set(key, (credits.get(key) ?? 0) + 1);
}
