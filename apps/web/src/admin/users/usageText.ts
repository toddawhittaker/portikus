import {
	type AdminWorkspaceSummary,
	type AdminWorkspaceUsage,
	USAGE_WINDOW_MINUTES,
	type UsageWindow,
	type UsageWindowMinutes,
} from "@portikus/contracts";

/** Words for the Users list's usage columns (SPEC.md section 20.1). */

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export function windowLabel(minutes: UsageWindowMinutes): string {
	return minutes === "1" ? "1 minute" : `${minutes} minutes`;
}

/** Percent of the CPU limit; a trace shows as "<1%" so a busy-looking zero never reads as idle. */
export function cpuText(window: UsageWindow): string {
	const percent = window.cpuPercent;
	if (percent > 0 && percent < 1) return "<1%";
	return `${Math.round(percent)}%`;
}

/** Mbit/s with one decimal under 100, whole above; a trace shows as "<0.1". */
export function mbitText(mbit: number): string {
	if (mbit > 0 && mbit < 0.1) return "<0.1";
	return mbit >= 100 ? String(Math.round(mbit)) : mbit.toFixed(1);
}

/**
 * "12.4 down, 0.8 up" in Mbit/s; a direction with no counters says so in
 * words ("12.4 down, up not measured"), and null when neither has any. A
 * `unit` goes after each figure that was measured ("12.4 Mbit/s down, up not
 * measured"), for a line with no column heading to carry it.
 */
export function networkText(window: UsageWindow, unit = ""): string | null {
	if (window.downMbit === null && window.upMbit === null) return null;
	const down =
		window.downMbit === null
			? "down not measured"
			: `${mbitText(window.downMbit)}${unit} down`;
	const up =
		window.upMbit === null ? "up not measured" : `${mbitText(window.upMbit)}${unit} up`;
	return `${down}, ${up}`;
}

function gibNumber(bytes: number): string {
	return (bytes / GIB).toFixed(1);
}

/** "4.2 GiB", or whole MiB under a tenth of a GiB. */
export function sizeText(bytes: number): string {
	if (bytes < GIB / 10) return `${Math.round(bytes / MIB)} MiB`;
	return `${gibNumber(bytes)} GiB`;
}

type Storage = NonNullable<AdminWorkspaceUsage["storage"]>;

/** "4.2 GiB (Docker 3.1)": the student's total, with the Docker share. */
export function storageText(storage: Storage): string {
	return `${sizeText(storage.totalBytes)} (Docker ${gibNumber(storage.dockerBytes)})`;
}

/** The four volumes the split names, in the order an administrator thinks of them. */
export function volumeParts(storage: Storage): { label: string; text: string }[] {
	return [
		{ label: "Root", text: sizeText(storage.rootBytes) },
		{ label: "Home", text: sizeText(storage.homeBytes) },
		{ label: "Docker", text: sizeText(storage.dockerBytes) },
		{ label: "Recovery", text: sizeText(storage.recoveryBytes) },
	];
}

/** What a dash in CPU or Network means, for a screen reader. */
export function dashMeaning(workspace: AdminWorkspaceSummary | null): string {
	if (!workspace) return "No workspace";
	return workspace.state === "running" ? "Not measured yet" : "Not running";
}

/** The chosen window's figures, or null when it was not running. */
export function windowOf(
	workspace: AdminWorkspaceSummary | null,
	minutes: UsageWindowMinutes,
): UsageWindow | null {
	return workspace?.usage?.windows[minutes] ?? null;
}

export function isWindowMinutes(value: string): value is UsageWindowMinutes {
	return (USAGE_WINDOW_MINUTES as readonly string[]).includes(value);
}

/** The marker on a figure averaged over less than its full window. */
export const SHORTER_WINDOW = "Shorter window";

/** All three windows, one line each, the cut-short ones marked and the unmeasured ones said so. */
export function windowItems(
	workspace: AdminWorkspaceSummary,
	text: (window: UsageWindow) => string | null,
): string[] {
	return USAGE_WINDOW_MINUTES.map((minutes) => {
		const window = windowOf(workspace, minutes);
		const figure = window ? text(window) : null;
		const marker = window?.short ? ` (${SHORTER_WINDOW.toLowerCase()})` : "";
		return `${windowLabel(minutes)}: ${figure ?? "not measured"}${marker}`;
	});
}
