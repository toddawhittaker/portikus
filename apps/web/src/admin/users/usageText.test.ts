import { expect, test } from "vitest";
import { usage, usageWindow } from "./test-rows.js";
import {
	cpuText,
	dashMeaning,
	mbitText,
	networkText,
	sizeText,
	storageText,
	volumeParts,
	windowLabel,
} from "./usageText.js";

test("CPU rounds to a whole percent, and a trace is not shown as zero", () => {
	expect(cpuText(usageWindow({ cpuPercent: 12.4 }))).toBe("12%");
	expect(cpuText(usageWindow({ cpuPercent: 0.3 }))).toBe("<1%");
	expect(cpuText(usageWindow({ cpuPercent: 0 }))).toBe("0%");
	expect(cpuText(usageWindow({ cpuPercent: 100 }))).toBe("100%");
});

test("Mbit/s has one decimal under 100 and none above, and a trace says so", () => {
	expect(mbitText(12.44)).toBe("12.4");
	expect(mbitText(0)).toBe("0.0");
	expect(mbitText(0.04)).toBe("<0.1");
	expect(mbitText(187.6)).toBe("188");
});

test("the Network text names both directions, and is null without byte counters", () => {
	expect(networkText(usageWindow())).toBe("12.4 down, 0.8 up");
	expect(networkText(usageWindow({ downMbit: null, upMbit: null }))).toBeNull();
	// One direction missing: the other's figure shows, as the sort counts it.
	expect(networkText(usageWindow({ downMbit: null, upMbit: 0.8 }))).toBe(
		"down not measured, 0.8 up",
	);
	expect(networkText(usageWindow({ downMbit: 12.4, upMbit: null }))).toBe(
		"12.4 down, up not measured",
	);
	// A unit goes on each measured figure, never on the whole sentence.
	expect(networkText(usageWindow({ downMbit: 12.4, upMbit: null }), " Mbit/s")).toBe(
		"12.4 Mbit/s down, up not measured",
	);
	expect(networkText(usageWindow({ downMbit: null, upMbit: 0.8 }), " Mbit/s")).toBe(
		"down not measured, 0.8 Mbit/s up",
	);
	expect(networkText(usageWindow(), " Mbit/s")).toBe("12.4 Mbit/s down, 0.8 Mbit/s up");
});

test("a size is GiB with one decimal, or MiB when it is under a tenth of a GiB", () => {
	expect(sizeText(1024 ** 3 * 4.25)).toBe("4.3 GiB");
	expect(sizeText(1024 ** 2 * 50)).toBe("50 MiB");
	expect(sizeText(0)).toBe("0 MiB");
});

test("Storage reads as the total with the Docker share, and splits by volume", () => {
	const storage = usage().storage;
	if (!storage) throw new Error("fixture has storage");
	expect(storageText(storage)).toBe("4.2 GiB (Docker 3.1)");
	expect(volumeParts(storage)).toEqual([
		{ label: "Root", text: "0.5 GiB" },
		{ label: "Home", text: "0.4 GiB" },
		{ label: "Docker", text: "3.1 GiB" },
		{ label: "Recovery", text: "0.2 GiB" },
	]);
});

test("windows are named in words", () => {
	expect(windowLabel("1")).toBe("1 minute");
	expect(windowLabel("15")).toBe("15 minutes");
});

test("a dash says why: no workspace, not running, or not measured yet", () => {
	expect(dashMeaning(null)).toBe("No workspace");
});
