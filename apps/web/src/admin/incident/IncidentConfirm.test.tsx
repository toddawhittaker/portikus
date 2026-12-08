import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, StepUpCancelledError } from "../../api/request.js";
import { renderWithQuery } from "../../test-utils.js";
import { IncidentConfirm } from "./IncidentConfirm.js";

afterEach(() => vi.restoreAllMocks());

function open(run: () => Promise<unknown>, onClose = vi.fn()) {
	renderWithQuery(
		<IncidentConfirm
			id="incident-test"
			title="Do the thing?"
			description="It does the thing."
			confirmLabel="Do it"
			run={run}
			onClose={onClose}
		/>,
	);
	return { onClose, dialog: screen.getByTestId("incident-test") };
}

test("it is the destructive confirmation, and Cancel closes without running", () => {
	const run = vi.fn(async () => undefined);
	const { dialog, onClose } = open(run);
	expect(screen.getByRole("alertdialog", { name: "Do the thing?" })).toBe(dialog);
	expect(within(dialog).getByTestId("dialog-confirm").className).toContain("danger");
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	expect(onClose).toHaveBeenCalledTimes(1);
	expect(run).not.toHaveBeenCalled();
});

test("confirming runs the action and closes once it is done", async () => {
	let finish = () => {};
	const run = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const { dialog, onClose } = open(run);
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	// While it works, the dialog stays and cannot be cancelled.
	await waitFor(() =>
		expect(
			within(dialog)
				.getByRole("button", { name: "Cancel" })
				.getAttribute("aria-disabled"),
		).toBe("true"),
	);
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	expect(onClose).not.toHaveBeenCalled();
	// A second click while it works does not run it twice.
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	expect(run).toHaveBeenCalledTimes(1);
	finish();
	await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

test("cancelling the proof leaves the dialog open and says nothing", async () => {
	const run = vi.fn(async () => {
		throw new StepUpCancelledError();
	});
	const { dialog, onClose } = open(run);
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(run).toHaveBeenCalled());
	await waitFor(() =>
		expect(
			within(dialog).getByTestId("dialog-confirm").getAttribute("aria-busy"),
		).not.toBe("true"),
	);
	expect(onClose).not.toHaveBeenCalled();
	expect(within(dialog).queryByRole("alert")).toBeNull();
});

test("a refusal is read inside the dialog, which stays to try again", async () => {
	const run = vi
		.fn<() => Promise<void>>()
		.mockRejectedValueOnce(
			new ApiError(403, "That code did not work.", "STEP_UP_REQUIRED"),
		)
		.mockResolvedValueOnce(undefined);
	const { dialog, onClose } = open(run);
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	const alert = await within(dialog).findByRole("alert");
	expect(alert.textContent).toBe("That code did not work.");
	expect(onClose).not.toHaveBeenCalled();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
	expect(run).toHaveBeenCalledTimes(2);
});

test("an error that is not the API's reads as the usual sentence, never the raw message", async () => {
	const { dialog } = open(async () => {
		throw new Error("TypeError: fetch failed at 10.0.0.1");
	});
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	const alert = await within(dialog).findByRole("alert");
	expect(alert.textContent).toBe("Something went wrong. Please try again.");
});
