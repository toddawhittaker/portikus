import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { AccountConflict } from "./AccountConflict.js";

test("the page tells someone why they are not signed in and that an invitation will work later", () => {
	render(<AccountConflict />);
	expect(screen.getByTestId("page-account-conflict")).toBeDefined();
	const heading = screen.getByRole("heading", { level: 1 });
	expect(heading.textContent).toBe("An older account uses this sign-in");
	expect(document.activeElement).toBe(heading);
	const text = screen.getByTestId("page-account-conflict").textContent ?? "";
	expect(text).toContain("You are not signed in");
	expect(text).toContain("they have been told");
	expect(text).toContain("If you have an invitation, it will work once");
	expect(
		screen.getByRole("link", { name: "Back to sign in" }).getAttribute("href"),
	).toBe("/");
});
