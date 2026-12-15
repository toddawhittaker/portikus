import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import {
	claimLocalLayouts,
	readLocalLayout,
	writeLocalLayout,
} from "../layout/local.js";

vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
		<a href={to} {...rest}>
			{children}
		</a>
	),
}));
vi.mock("../useMe.js", () => ({ useMe: () => ({ status: "anonymous" }) }));

import { NotAuthorized } from "./NotAuthorized.js";
import { SignOutFooter } from "./SignOutFooter.js";

afterEach(() => {
	cleanup();
	localStorage.clear();
});

// Every Sign out button goes through the shared helper, so no layout stays
// behind for the next person at this browser (SPEC.md section 24.2).
test.each([
	["SignOutFooter", <SignOutFooter key="a" />],
	["NotAuthorized", <NotAuthorized key="b" />],
])("%s: Sign out clears the browser-local layout, then submits", (_name, page) => {
	claimLocalLayouts("user-a");
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")?.activeTabId).toBe("tab-1");
	render(page);
	const form = document.querySelector('form[action="/auth/logout"]') as HTMLFormElement;
	const submitted = vi.fn((event: Event) => event.preventDefault());
	form.addEventListener("submit", submitted);

	fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

	expect(submitted).toHaveBeenCalledOnce();
	expect(readLocalLayout("project-a")).toBeNull();
	// A later write, as the layout saver's pagehide flush makes, stays out.
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();
});
