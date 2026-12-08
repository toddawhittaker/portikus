import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ADMIN_TABS, type AdminTab } from "../tabs.js";
import {
	ADMIN_INDEX,
	groupOf,
	isIndexId,
	reachableEntries,
	whereOf,
} from "./adminIndex.js";

const ADMIN_DIR = join(import.meta.dirname, "..");

/** Where each tab's own components are: its folder, and the file at the admin root that opens it. */
const TAB_SOURCES: Record<AdminTab, readonly string[]> = {
	users: ["users", "WorkspacesTab.tsx"],
	keys: ["api-keys"],
	health: ["health"],
	logs: ["logs"],
	audit: ["audit"],
	agents: ["agent-usage"],
	network: ["network"],
	backups: ["backups"],
	image: ["image"],
	certificate: ["certificate"],
	docker: ["docker"],
	signin: ["signin"],
	address: ["address"],
	ai: ["ai"],
	pricing: ["pricing"],
	settings: ["settings", "SettingsTab.tsx"],
	shell: ["root-shell"],
};

/** Every non-test source file under `path`, a folder or one file. */
function sources(path: string): string[] {
	if (!statSync(path).isDirectory()) return [path];
	return readdirSync(path, { withFileTypes: true }).flatMap((item) => {
		const child = join(path, item.name);
		if (item.isDirectory()) return sources(child);
		return /\.tsx?$/.test(item.name) && !/\.test\./.test(item.name) ? [child] : [];
	});
}

/** The code of a file, with its comments taken out, so an id written only in one is not counted. */
function withoutComments(text: string): string {
	return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** The code of one tab's own files. */
function tabCode(tab: AdminTab): string {
	return TAB_SOURCES[tab]
		.flatMap((name) => sources(join(ADMIN_DIR, name)))
		.map((path) => withoutComments(readFileSync(path, "utf8")))
		.join("\n");
}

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

test("every id the index names is written as an id in its own tab's code", () => {
	// The e2e spec renders each tab and checks the id is drawn and takes focus;
	// this catches a rename, or an id moved to another tab, in the quick run.
	for (const entry of ADMIN_INDEX) {
		if (entry.id === null) continue;
		// As an `id="..."` attribute or an `id: "..."` property, not a test id and not a comment.
		const written = new RegExp(`\\bid(=\\{?|: )"${entry.id}"`).test(tabCode(entry.tab));
		expect(written, `${entry.tab}: ${entry.label} (${entry.id})`).toBe(true);
	}
});

test("an id written only in a comment, or in another tab, does not count", () => {
	const there = (tab: AdminTab, id: string) =>
		new RegExp(`\\bid(=\\{?|: )"${id}"`).test(tabCode(tab));
	expect(there("settings", "settings-mail")).toBe(true);
	// The Settings ids belong to Settings, not to the Users tab.
	expect(there("users", "settings-mail")).toBe(false);
	const text = withoutComments(
		'// id="in-a-line"\n/* id="in-a-block" */ <h3 id="drawn" />\nconst url = "http://x";',
	);
	expect(text).toContain('id="drawn"');
	expect(text).not.toContain("in-a-line");
	expect(text).not.toContain("in-a-block");
	expect(text).toContain("http://x");
});

test("the Root shell entry is reachable only where root shells are on", () => {
	expect(reachableEntries(false, false).some((entry) => entry.tab === "shell")).toBe(
		false,
	);
	expect(reachableEntries(true, false).some((entry) => entry.tab === "shell")).toBe(
		true,
	);
});

test("the LDAP carry-over is offered only while LDAP is the sign-in provider", () => {
	const carry = (entries: readonly { id: string | null }[]) =>
		entries.some((entry) => entry.id === "admin-signin-ldap");
	expect(carry(reachableEntries(false, false))).toBe(false);
	expect(carry(reachableEntries(false, true))).toBe(true);
	// Every other entry is the same either way.
	expect(reachableEntries(false, true)).toHaveLength(
		reachableEntries(false, false).length + 1,
	);
});

test("an address names only a section of the tab it is on", () => {
	expect(isIndexId("settings", "settings-mail")).toBe(true);
	expect(isIndexId("users", "settings-mail")).toBe(false);
	expect(isIndexId("settings", "100%")).toBe(false);
	expect(isIndexId("settings", "")).toBe(false);
});

test("every tab has an index entry", () => {
	expect(Object.keys(TAB_SOURCES).sort()).toEqual([...ADMIN_TABS].sort());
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
