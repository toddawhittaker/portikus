import { readFile, stat } from "node:fs/promises";

/** A root timer's status file older than this is ignored, since its timer has stopped. */
const ROOT_STATUS_MAX_AGE_MS = 5 * 60_000;

/** A status file stamped further ahead than this means the host clock went back. */
const ROOT_STATUS_MAX_FUTURE_MS = 60_000;

/** A status file larger than this is not one the timers write, so it is treated as missing. */
const ROOT_STATUS_MAX_BYTES = 4 * 1024 * 1024;

/** True when `observedAt` is a recent time: not over five minutes old, nor over a minute ahead of `now`. */
export function isFreshStatus(observedAt: unknown, now: Date): boolean {
	if (typeof observedAt !== "string") return false;
	const age = now.getTime() - Date.parse(observedAt);
	return age <= ROOT_STATUS_MAX_AGE_MS && age >= -ROOT_STATUS_MAX_FUTURE_MS;
}

/**
 * The JSON object in one of the host's root-written status files, or null
 * when the file is missing, oversized, unreadable, not an object, or stale.
 * The controller is unprivileged and cannot run the commands behind them.
 */
export async function readRootStatusFile(
	path: string,
	now: Date,
): Promise<Record<string, unknown> | null> {
	let parsed: unknown;
	try {
		if ((await stat(path)).size > ROOT_STATUS_MAX_BYTES) return null;
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return null;
	}
	const body = parsed as Record<string, unknown>;
	return isFreshStatus(body.observedAt, now) ? body : null;
}
