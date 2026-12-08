import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ADMIN_TABS } from "../tabs.js";
import { ADMIN_INDEX, groupOf, reachableEntries, whereOf } from "./adminIndex.js";

const ADMIN_DIR = join(import.meta.dirname, "..");

/** Every non-test source file of the admin area outside this folder. */
function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
		const path = join(dir, item.name);
		if (item.isDirectory()) return item.name === "search" ? [] : sources(path);
		return /\.(tsx?|css)$/.test(item.name) && !/\.test\./.test(item.name) ? [path] : [];
	});
}

const SOURCE = sources(ADMIN_DIR)
	.map((path) => readFileSync(path, "utf8"))
	.join("\n");

test("every tab can be found by its own entry, once", () => {
	for (const tab of ADMIN_TABS) {
		const own = ADMIN_INDEX.filter((entry) => entry.tab === tab && entry.id === null);
		expect(own, tab).toHaveLength(1);
	}
});

test("no two entries name the same place", () => {
	const places = ADMIN_INDEX.map((entry) => `${entry.tab}#${entry.id ?? ""}`);
	expect(new Set(places).size).toBe(places.length);
});

test("every id the index names is still written in the admin source", () => {
	// The e2e spec renders each tab and checks the id is on the page; this
	// catches a rename in the quick run, before any browser starts.
	for (const entry of ADMIN_INDEX) {
		if (entry.id === null) continue;
		// As an `id="…"` attribute or an `id: "…"` property, not a test id.
		const written = new RegExp(`\\bid(=\\{?|: )"${entry.id}"`).test(SOURCE);
		expect(written, `${entry.tab}: ${entry.label} (${entry.id})`).toBe(true);
	}
});

test("the Root shell entry is reachable only where root shells are on", () => {
	expect(reachableEntries(false).some((entry) => entry.tab === "shell")).toBe(false);
	expect(reachableEntries(true).some((entry) => entry.tab === "shell")).toBe(true);
});

test("a result says where it is: a tab's group, or a section's tab", () => {
	const tab = ADMIN_INDEX.find(
		(entry) => entry.tab === "settings" && entry.id === null,
	);
	const mail = ADMIN_INDEX.find((entry) => entry.id === "settings-mail");
	expect(groupOf("settings")).toBe("Site");
	expect(tab && whereOf(tab)).toBe("Site");
	expect(mail && whereOf(mail)).toBe("Settings");
});
