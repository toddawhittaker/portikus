import type { StepUpNeed } from "@portikus/contracts";
import { TOAST_DURATION_MS } from "@portikus/ui";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setStepUpPrompt } from "../../api/stepUpPrompt.js";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { EndAllSessions, endedText } from "./EndAllSessions.js";

/** End every session (SPEC.md sections 5.3 and 20.1): confirmed, proved every time, counted. */

const NEED: StepUpNeed = { kind: "every_time", purpose: "end_sessions" };

let needs: StepUpNeed[];
let proof: boolean;
let refuse: boolean;
let posts: { url: string; method: string; body: unknown }[];
let answer: () => Response;

beforeEach(() => {
	needs = [];
	posts = [];
	proof = true;
	refuse = true;
	answer = () => json(200, { sessions: 12, previewSessions: 1 });
	setStepUpPrompt(async (need) => {
		needs.push(need);
		if (proof) refuse = false;
		return proof;
	});
	stubFetch((url, init) => {
		if (refuse) {
			return json(403, {
				code: "STEP_UP_REQUIRED",
				message: "Confirm it's you first.",
				stepUp: NEED,
			});
		}
		posts.push({
			url,
			method: init?.method ?? "GET",
			body: init?.body ? JSON.parse(String(init.body)) : null,
		});
		return answer();
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	setStepUpPrompt(null);
});

async function openDialog() {
	fireEvent.click(screen.getByRole("button", { name: "End every session…" }));
	return await screen.findByTestId("end-all-sessions-dialog");
}

test("the counts read with the right plurals", () => {
	expect(endedText(12, 3)).toBe("Ended 12 sessions and 3 preview sessions.");
	expect(endedText(1, 1)).toBe("Ended 1 session and 1 preview session.");
	expect(endedText(0, 0)).toBe("Ended 0 sessions and 0 preview sessions.");
	expect(endedText(1234, 0)).toBe("Ended 1,234 sessions and 0 preview sessions.");
});

test("the dialog says the caller's own session stays, and what else is kept", async () => {
	renderWithQuery(<EndAllSessions />);
	const dialog = await openDialog();
	expect(screen.getByRole("alertdialog", { name: "End every session?" })).toBe(dialog);
	expect(dialog.textContent).toContain("Your own session stays");
	expect(dialog.textContent).toContain("single sign-on provider");
	expect(dialog.textContent).toContain("API keys");
	expect(within(dialog).getByTestId("dialog-confirm").className).toContain("danger");
	expect(posts).toEqual([]);
});

test("confirming asks for the end_sessions proof, then reports the counts", async () => {
	renderWithQuery(<EndAllSessions />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(posts).toHaveLength(1));
	expect(needs).toEqual([NEED]);
	expect(posts).toEqual([
		{ url: "/admin/incident/end-sessions", method: "POST", body: {} },
	]);
	expect(await screen.findByText("Every other session has ended")).toBeTruthy();
	expect(
		screen.getByText(
			"Ended 12 sessions and 1 preview session. Your own session stays.",
		),
	).toBeTruthy();
	await waitFor(() =>
		expect(screen.queryByTestId("end-all-sessions-dialog")).toBeNull(),
	);
});

test("the counts stay on screen past the usual toast time until dismissed", async () => {
	// The clock is fake from the start, so the toast's own timer is the one advanced.
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		renderWithQuery(<EndAllSessions />);
		const dialog = await openDialog();
		fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
		await screen.findByText("Every other session has ended");
		act(() => {
			vi.advanceTimersByTime(TOAST_DURATION_MS.success + 10_000);
		});
		expect(screen.getByText("Every other session has ended")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		await waitFor(() =>
			expect(screen.queryByText("Every other session has ended")).toBeNull(),
		);
	} finally {
		vi.useRealTimers();
	}
});

test("cancelling the proof ends nothing and leaves the dialog open", async () => {
	proof = false;
	renderWithQuery(<EndAllSessions />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	await waitFor(() => expect(needs).toHaveLength(1));
	expect(posts).toEqual([]);
	expect(screen.getByTestId("end-all-sessions-dialog")).toBe(dialog);
});

test("Cancel ends nothing", async () => {
	renderWithQuery(<EndAllSessions />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() =>
		expect(screen.queryByTestId("end-all-sessions-dialog")).toBeNull(),
	);
	expect(posts).toEqual([]);
	expect(needs).toEqual([]);
});

test("a failure is read in the dialog and no counts are reported", async () => {
	refuse = false;
	answer = () =>
		json(500, { code: "INTERNAL", message: "Sessions could not be ended." });
	renderWithQuery(<EndAllSessions />);
	const dialog = await openDialog();
	fireEvent.click(within(dialog).getByTestId("dialog-confirm"));
	expect((await within(dialog).findByRole("alert")).textContent).toBe(
		"Sessions could not be ended.",
	);
	expect(screen.queryByText("Every other session has ended")).toBeNull();
});
