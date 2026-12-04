/** What a revoke or expire could not undo is read out when it appears (SPEC.md section 25.8). */
import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { UndoProblems } from "./KeyUndo.js";

const ITEM = {
	id: 7,
	label: "Made Ada Lovelace an administrator",
	message: "Ada Lovelace is the last administrator.",
};

test("the problems region is mounted, assertive and empty before there is anything to say", () => {
	render(<UndoProblems items={[]} />);
	const region = screen.getByTestId("api-keys-not-undone-region");
	expect(region.getAttribute("role")).toBe("alert");
	expect(region.getAttribute("aria-live")).toBe("assertive");
	expect(region.textContent).toBe("");
	expect(screen.queryByTestId("api-keys-not-undone")).toBeNull();
});

test("the same region is filled in when problems arrive, not mounted with them", () => {
	const { rerender } = render(<UndoProblems items={[]} />);
	const region = screen.getByTestId("api-keys-not-undone-region");
	rerender(<UndoProblems items={[ITEM]} />);
	expect(screen.getByTestId("api-keys-not-undone-region")).toBe(region);
	expect(region.textContent).toContain("1 change could not be undone.");
	expect(region.textContent).toContain("Ada Lovelace is the last administrator.");
	rerender(<UndoProblems items={[]} />);
	expect(region.textContent).toBe("");
});
