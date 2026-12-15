import { buttonClass } from "@portikus/ui";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
		<a href={to} {...rest}>
			{children}
		</a>
	),
	Navigate: () => null,
	useSearch: () => ({}),
}));
vi.mock("../useMe.js", () => ({
	useMe: () => ({ status: "anonymous" }),
	gatePath: () => null,
}));
vi.mock("../api/workspace.js", () => ({ useEnsureWorkspace: () => ({}) }));

import { markSigningOut, readLocalLayout, writeLocalLayout } from "../layout/local.js";
import { AdministratorsOnly } from "./AdministratorsOnly.js";
import { SessionEnded } from "./SessionEnded.js";
import { SignIn } from "./SignIn.js";
import { WorkspaceNotFound } from "./WorkspaceNotFound.js";

afterEach(cleanup);

// Each page's one call to action is a link the shared Button class dresses as
// the primary action, so it can't drift from Button (design/system/README.md).
test.each([
	["SignIn", <SignIn key="a" />, "Continue to institution sign-in", "/auth/login"],
	["SessionEnded", <SessionEnded key="b" />, "Sign in again", "/auth/login"],
	["AdministratorsOnly", <AdministratorsOnly key="c" />, "Open my workspace", "/"],
	[
		"WorkspaceNotFound (member)",
		<WorkspaceNotFound key="d" administrator={false} />,
		"Open my workspace",
		"/",
	],
	[
		"WorkspaceNotFound (administrator)",
		<WorkspaceNotFound key="e" administrator />,
		"Go to Administration",
		"/admin",
	],
])(
	"%s: its call to action is a link with the primary button class",
	(_n, page, name, href) => {
		render(page);
		const link = screen.getByRole("link", { name });
		expect(link.getAttribute("href")).toBe(href);
		for (const token of buttonClass("primary", "lg").split(" "))
			expect(link.classList.contains(token)).toBe(true);
	},
);

test("the sign-in page ends the signing-out marker, so layouts save again", () => {
	markSigningOut();
	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")).toBeNull();

	render(<SignIn />);

	writeLocalLayout("project-a", { activeTabId: "tab-1", viewStates: {} });
	expect(readLocalLayout("project-a")?.activeTabId).toBe("tab-1");
	localStorage.clear();
});

test("the sign-in button still spans its column", () => {
	render(<SignIn />);
	expect(
		screen.getByRole("link", { name: "Continue to institution sign-in" }).classList,
	).toContain("w-full");
});
