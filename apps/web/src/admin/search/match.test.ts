import { expect, test } from "vitest";
import { ADMIN_INDEX, type AdminIndexEntry } from "./adminIndex.js";
import { fold, MAX_RESULTS, matchAdmin } from "./match.js";

/** The labels of what a query finds, in order, for the readable assertions. */
function labels(query: string, entries: readonly AdminIndexEntry[] = ADMIN_INDEX) {
	return matchAdmin(query, entries).map((entry) => entry.label);
}

test("folding drops case, accents and punctuation", () => {
	expect(fold("  Pré-change   DB? ")).toBe("pre change db");
	expect(fold("Café ÉCOLE")).toBe("cafe ecole");
});

test("an empty or blank query finds nothing", () => {
	expect(matchAdmin("", ADMIN_INDEX)).toEqual([]);
	expect(matchAdmin("   ", ADMIN_INDEX)).toEqual([]);
	expect(matchAdmin("???", ADMIN_INDEX)).toEqual([]);
});

test("a query is not case sensitive and ignores accents", () => {
	expect(labels("EMAIL")).toContain("Email and alerts");
	expect(labels("émail")).toContain("Email and alerts");
	expect(labels("acceptable")).toEqual(labels("ACCEPTABLE"));
});

test("a synonym finds the section it names (the issue's examples)", () => {
	expect(labels("mail")[0]).toBe("Email and alerts");
	expect(labels("smtp")[0]).toBe("Email and alerts");
	expect(labels("pushover")[0]).toBe("Email and alerts");
	expect(labels("idle")[0]).toBe("When workspaces stop");
	expect(labels("acceptable use")[0]).toBe("Acceptable use");
	expect(labels("aup")[0]).toBe("Acceptable use");
	expect(labels("incident")).toContain("Incident controls");
	expect(labels("staff only")[0]).toBe("Incident controls");
	expect(labels("keys")).toEqual(
		expect.arrayContaining(["API keys", "Coding agent keys"]),
	);
});

test("this epic's new places are found by their own names", () => {
	expect(labels("incident controls")[0]).toBe("Incident controls");
	expect(labels("coding agent keys")[0]).toBe("Coding agent keys");
	expect(labels("new directory")[0]).toBe("Moving to a new directory?");
	expect(labels("end every session")[0]).toBe("End every session");
	// The Users tab's Network column steps aside at a narrow width, so the limit is found at the tab itself.
	expect(labels("network limit")[0]).toBe("Users");
	expect(labels("bandwidth")).toEqual(["Users"]);
	expect(labels("download audit")[0]).toBe("Download the audit trail");
});

test("an exact name ranks first, then a name's start, then a later word, then inside a word", () => {
	const entries: AdminIndexEntry[] = [
		{ tab: "settings", id: "a", label: "Backup sets", keywords: [] },
		{ tab: "settings", id: "b", label: "Offsets", keywords: [] },
		{ tab: "settings", id: "c", label: "Sets", keywords: [] },
		{ tab: "settings", id: "d", label: "Setsuna", keywords: [] },
	];
	expect(labels("sets", entries)).toEqual([
		"Sets",
		"Setsuna",
		"Backup sets",
		"Offsets",
	]);
});

test("a name outranks a synonym, which outranks the tab it is on", () => {
	const entries: AdminIndexEntry[] = [
		{ tab: "backups", id: "tab-hit", label: "Other", keywords: [] },
		{ tab: "settings", id: "synonym", label: "Other", keywords: ["backups"] },
		{ tab: "settings", id: "name", label: "Backups of things", keywords: [] },
	];
	expect(matchAdmin("backups", entries).map((entry) => entry.id)).toEqual([
		"name",
		"synonym",
		"tab-hit",
	]);
});

test("every word must fit, in any order", () => {
	expect(labels("use acceptable")).toContain("Acceptable use");
	expect(labels("acceptable zzz")).toEqual([]);
});

test("one character matches only where a word starts", () => {
	const found = labels("e");
	expect(found.length).toBeGreaterThan(0);
	// "Users" has an e inside it, but no word of it starts with one.
	expect(found).not.toContain("Users");
});

test("equal fits keep the index's own order, so a tab comes before its sections", () => {
	const found = matchAdmin("settings", ADMIN_INDEX);
	expect(found[0]?.tab).toBe("settings");
	expect(found[0]?.id).toBeNull();
});

test("no more than the most results are returned", () => {
	expect(matchAdmin("a", ADMIN_INDEX).length).toBe(MAX_RESULTS);
});

test("nothing matches a word that is nowhere", () => {
	expect(labels("zxqv")).toEqual([]);
});
