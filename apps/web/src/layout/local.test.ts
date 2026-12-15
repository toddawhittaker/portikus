import { afterEach, expect, test } from "vitest";
import {
	claimLocalLayouts,
	clearLocalLayouts,
	dropLayoutOwner,
	readLocalLayout,
	writeLocalLayout,
} from "./local";

afterEach(() => {
	localStorage.clear();
});

test("signing out clears every project's browser-local layout", () => {
	claimLocalLayouts("user-a");
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	writeLocalLayout("project-b", { activeTabId: "tab-2", viewStates: {} });
	localStorage.setItem("portikus.theme", "dark");
	expect(readLocalLayout("project-a")?.activeTabId).toBe("tab-1");

	clearLocalLayouts();

	expect(readLocalLayout("project-a")).toBeNull();
	expect(readLocalLayout("project-b")).toBeNull();
	// Only the layout keys go; other settings are not this function's business.
	expect(localStorage.getItem("portikus.theme")).toBe("dark");
});

test("a tab saves layouts only while the browser's owner is the user it loaded for", () => {
	claimLocalLayouts("user-a");
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")?.activeTabId).toBe("tab-1");

	// Signed out, from this tab or another: the owner is gone, so nothing is written back.
	clearLocalLayouts();
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();

	// Someone else signed in elsewhere in this browser: this tab's user is not the owner.
	localStorage.setItem("portikus.layoutOwner", "user-b");
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();

	// The same user back again: saving works.
	claimLocalLayouts("user-a");
	writeLocalLayout("project-a", { activeTabId: "tab-2", viewStates: {} });
	expect(readLocalLayout("project-a")?.activeTabId).toBe("tab-2");
});

test("a tab left on one user's project does not save into another user's browser storage", () => {
	// Tab 2 loaded for user A. A signs out and B signs in elsewhere; tab 2 then
	// refetches who is signed in and is told B. It still shows A's project.
	claimLocalLayouts("user-a");
	claimLocalLayouts("user-b");

	// The browser now belongs to B, but this tab's open project is still A's.
	expect(localStorage.getItem("portikus.layoutOwner")).toBe("user-b");
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();
});

test("dropping the owner stops this tab's saves", () => {
	claimLocalLayouts("user-a");
	dropLayoutOwner();
	expect(localStorage.getItem("portikus.layoutOwner")).toBeNull();
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();
});
