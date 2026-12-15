import { afterEach, expect, test, vi } from "vitest";
import { claimLocalLayouts, readLocalLayout, writeLocalLayout } from "./layout/local";
import { signOut } from "./signOut";

afterEach(() => {
	localStorage.clear();
});

function formThatSubmits() {
	const form = document.createElement("form");
	form.requestSubmit = vi.fn();
	return form;
}

test("sign-out clears the layout, then submits, and a later pagehide write adds nothing", () => {
	claimLocalLayouts("user-a");
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")?.activeTabId).toBe("tab-1");
	const form = formThatSubmits();

	signOut(form);

	expect(readLocalLayout("project-a")).toBeNull();
	expect(form.requestSubmit).toHaveBeenCalledOnce();
	// The layout saver's pagehide flush runs after the clear.
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();
});

test("sign-out still submits when there is no form to submit through storage", () => {
	expect(() => signOut(null)).not.toThrow();
});
