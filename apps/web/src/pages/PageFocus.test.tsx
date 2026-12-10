import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => (
		<a href={to} {...rest}>
			{children}
		</a>
	),
}));
vi.mock("../useMe.js", () => ({ useMe: () => ({ status: "anonymous" }) }));

import { AdministratorsOnly } from "./AdministratorsOnly.js";
import { NotAuthorized } from "./NotAuthorized.js";
import { NotFound } from "./NotFound.js";
import { SessionEnded } from "./SessionEnded.js";
import { WorkspaceNotFound } from "./WorkspaceNotFound.js";

afterEach(cleanup);

/**
 * A page that replaces what was on screen moves focus to its heading, so a
 * keyboard or screen-reader user starts at the top of it (SPEC.md section
 * 25.8, WCAG 2.4.3), as NotInvited, Unlinked and AccountConflict do.
 */
test.each([
	["AdministratorsOnly", <AdministratorsOnly key="a" />],
	["NotAuthorized", <NotAuthorized key="b" />],
	["NotFound", <NotFound key="c" />],
	["SessionEnded", <SessionEnded key="d" />],
	["WorkspaceNotFound (member)", <WorkspaceNotFound key="e" administrator={false} />],
	["WorkspaceNotFound (administrator)", <WorkspaceNotFound key="f" administrator />],
])("%s focuses its heading when it appears", (_name, page) => {
	render(page);
	const heading = screen.getByRole("heading", { level: 1 });
	expect(heading.getAttribute("tabindex")).toBe("-1");
	expect(document.activeElement).toBe(heading);
});
