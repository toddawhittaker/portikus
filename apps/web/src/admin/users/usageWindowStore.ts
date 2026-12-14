import type { UsageWindowMinutes } from "@portikus/contracts";
import { isWindowMinutes } from "./usageText.js";

export const USAGE_WINDOW_STORAGE_KEY = "portikus.admin.usersUsageWindow";

/** The remembered usage window, or 5 minutes; storage may be missing or refuse. */
export function readStoredUsageWindow(): UsageWindowMinutes {
	try {
		const stored = localStorage.getItem(USAGE_WINDOW_STORAGE_KEY);
		return stored !== null && isWindowMinutes(stored) ? stored : "5";
	} catch {
		return "5";
	}
}

export function storeUsageWindow(minutes: UsageWindowMinutes): void {
	try {
		localStorage.setItem(USAGE_WINDOW_STORAGE_KEY, minutes);
	} catch {
		// A browser that refuses storage still switches for this visit.
	}
}
