import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NameDialog } from "./NameDialog.js";

describe("the name dialog", () => {
	/**
	 * The dialog selects the name on the frame after it opens. On a busy
	 * machine that frame can land after the student has started typing, and
	 * selecting then would let the next key replace what was typed.
	 */
	it("leaves a name typed before its first frame unselected", async () => {
		render(
			<NameDialog
				title="Rename draft.md"
				label="New name"
				confirmLabel="Rename"
				initial="draft.md"
				onSubmit={() => {}}
				onClose={() => {}}
			/>,
		);
		const field = screen.getByTestId("field-file-name") as HTMLInputElement;
		fireEvent.change(field, { target: { value: "notes.m" } });
		field.setSelectionRange(7, 7);

		await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

		expect([field.selectionStart, field.selectionEnd]).toEqual([7, 7]);
	});

	it("the Close button dismisses it once, through the dialog root", () => {
		const onClose = vi.fn();
		render(
			<NameDialog
				title="New file"
				label="Name"
				confirmLabel="Create"
				onSubmit={() => {}}
				onClose={onClose}
			/>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
