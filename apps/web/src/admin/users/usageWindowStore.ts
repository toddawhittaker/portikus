import type { UsageWindowMinutes } from "@portikus/contracts";
import { NO_FILTERS } from "./filters.js";
import { isWindowMinutes } from "./usageText.js";

export const USAGE_WINDOW_STORAGE_KEY = "portikus.admin.usersUsageWindow";

/** The remembered usage window, or the default; storage may be missing or refuse. */
export function readStoredUsageWindow(): UsageWindowMinutes {
	try {
		const stored = localStorage.getItem(USAGE_WINDOW_STORAGE_KEY);
		return stored !== null && isWindowMinutes(stored) ? stored : NO_FILTERS.window;
	} catch {
		return NO_FILTERS.window;
	}
}

export function storeUsageWindow(minutes: UsageWindowMinutes): void {
	try {
		localStorage.setItem(USAGE_WINDOW_STORAGE_KEY, minutes);
	} catch {
		// A browser that refuses storage still switches for this visit.
	}
}
