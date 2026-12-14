import { ShapingStatus } from "@portikus/contracts";
import { readRootStatusFile } from "./root-status-file.js";

/** Written every minute by the firewall role's root timer (SPEC.md section 23.6). */
const SHAPING_STATUS_PATH = "/run/portikus-shaping.json";

/**
 * The upload shaping classes from the host's status file, or null when the
 * file is missing, malformed or stale, which the Health tab shows as no
 * shaping figures. A file with both classes null means shaping is off.
 */
export async function readShapingStatus(
	now: Date,
	path = SHAPING_STATUS_PATH,
): Promise<ShapingStatus | null> {
	const body = await readRootStatusFile(path, now);
	if (body === null) return null;
	const parsed = ShapingStatus.safeParse(body);
	return parsed.success ? parsed.data : null;
}
