import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setStepUpPrompt } from "../api/stepUpPrompt.js";
import { json, stubFetch } from "../test-utils.js";
import {
	ApprovalCard,
	type ApprovalCardData,
	EXPIRED_CARD_TEXT,
	UNTRUSTED_NOTE_TEXT,
} from "./ApprovalCard";

afterEach(cleanup);

const CHANGE: ApprovalCardData = {
	type: "permission",
	id: "call-1",
	toolName: "users_disable",
	title: "Disable a user's account",
	input: { userId: "fake-user", reason: "left the course" },
	risk: "change",
	options: [
		{ id: "approve", label: "Allow", decision: "allowed" },
		{ id: "always", label: "Always allow", decision: "allowedAlways" },
		{ id: "reject", label: "Deny", decision: "denied" },
	],
};

const DESTRUCTIVE: ApprovalCardData = {
	...CHANGE,
	id: "call-2",
	toolName: "users_delete",
	title: "Delete a user",
	risk: "destructive",
	confirmText: "users_delete",
};

test("a notice is shown as plain text, not in a live region, and the card's own errors still use the alert", () => {
	const { rerender } = render(
		<ApprovalCard card={CHANGE} onAnswer={() => false} notice="Ask again here." />,
	);
	const notice = screen.getByTestId("approval-notice");
	expect(notice.textContent).toBe("Ask again here.");
	expect(notice.closest("[role], [aria-live]")).toBeNull();
	// It is not an error, so it does not wear the error red.
	expect(notice.className).toBe("pk-assistant-card-notice");
	expect(screen.getByRole("alert").textContent).toBe("");
	// An error of the card's own replaces the notice, in the alert.
	fireEvent.click(screen.getByRole("button", { name: "Approve" }));
	expect(screen.getByRole("alert").textContent).toMatch(/not connected/);
	expect(screen.queryByTestId("approval-notice")).toBeNull();
	// The panel clearing the notice takes it off the card.
	rerender(<ApprovalCard card={CHANGE} onAnswer={() => false} notice="" />);
	expect(screen.queryByTestId("approval-notice")).toBeNull();
});

test("a change card is drawn from the card's fields: title, risk, operation and an inputs table", () => {
	render(<ApprovalCard card={CHANGE} onAnswer={() => true} />);
	expect(
		screen.getByRole("heading", { name: "Disable a user's account" }),
	).toBeTruthy();
	expect(screen.getByTestId("approval-risk").textContent).toBe("Change");
	expect(screen.getByText("users_disable")).toBeTruthy();
	const table = screen.getByRole("table", { name: "Inputs" });
	const rows = within(table).getAllByRole("row").slice(1);
	expect(rows.map((row) => row.textContent)).toEqual([
		"userIdfake-user",
		"reasonleft the course",
	]);
	// Approve and Deny only; a lasting option is never offered.
	expect(screen.queryByText("Always allow")).toBeNull();
	expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
		"Approve",
		"Deny",
	]);
});

test("Approve answers with the option that allows, with no confirmation", () => {
	const onAnswer = vi.fn(() => true);
	render(<ApprovalCard card={CHANGE} onAnswer={onAnswer} autoFocus />);
	const approve = screen.getByRole("button", { name: "Approve" });
	// A new card is read from its title first, not from a button.
	expect(document.activeElement).toBe(
		screen.getByRole("heading", { name: "Disable a user's account" }),
	);
	fireEvent.click(approve);
	expect(onAnswer).toHaveBeenCalledWith("approve", undefined);
	// One answer per card.
	fireEvent.click(screen.getByRole("button", { name: "Deny" }));
	expect(onAnswer).toHaveBeenCalledTimes(1);
});

test("Deny answers with the option that denies", () => {
	const onAnswer = vi.fn(() => true);
	render(<ApprovalCard card={CHANGE} onAnswer={onAnswer} />);
	fireEvent.click(screen.getByRole("button", { name: "Deny" }));
	expect(onAnswer).toHaveBeenCalledWith("reject", undefined);
});

test("a destructive card stays locked until its confirmation text is typed exactly", () => {
	const onAnswer = vi.fn(() => true);
	render(<ApprovalCard card={DESTRUCTIVE} onAnswer={onAnswer} autoFocus />);
	expect(screen.getByTestId("approval-risk").textContent).toBe("Destructive");
	const box = screen.getByLabelText("Type users_delete to approve");
	expect(document.activeElement).toBe(
		screen.getByRole("heading", { name: "Delete a user" }),
	);
	const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
	// Locked but focusable, and it says what unlocks it.
	expect(approve.disabled).toBe(false);
	expect(approve.getAttribute("aria-disabled")).toBe("true");
	expect(
		document.getElementById(approve.getAttribute("aria-describedby") ?? "")
			?.textContent,
	).toBe("Type users_delete to approve");
	for (const wrong of ["users_delet", "Users_delete", "users_delete "]) {
		fireEvent.change(box, { target: { value: wrong } });
		expect(approve.getAttribute("aria-disabled")).toBe("true");
		fireEvent.click(approve);
	}
	// Enter in the box cannot get past the lock either.
	fireEvent.submit(box.closest("form") as HTMLFormElement);
	expect(onAnswer).not.toHaveBeenCalled();

	fireEvent.change(box, { target: { value: "users_delete" } });
	expect(approve.hasAttribute("aria-disabled")).toBe(false);
	expect(approve.hasAttribute("aria-describedby")).toBe(false);
	fireEvent.click(approve);
	expect(onAnswer).toHaveBeenCalledWith("approve", "users_delete");
});

test("a destructive card can be denied without typing", () => {
	const onAnswer = vi.fn(() => true);
	render(<ApprovalCard card={DESTRUCTIVE} onAnswer={onAnswer} />);
	fireEvent.click(screen.getByRole("button", { name: "Deny" }));
	expect(onAnswer).toHaveBeenCalledWith("reject", undefined);
});

test("a destructive card without confirmation text can never be approved", () => {
	const { confirmText: _, ...card } = DESTRUCTIVE;
	const onAnswer = vi.fn(() => true);
	render(<ApprovalCard card={card} onAnswer={onAnswer} />);
	const approve = screen.getByRole("button", { name: "Approve" });
	expect(approve.getAttribute("aria-disabled")).toBe("true");
	fireEvent.click(approve);
	expect(onAnswer).not.toHaveBeenCalled();
});

test("an answer that could not be sent says so and leaves the buttons live", () => {
	const onAnswer = vi.fn(() => false);
	render(<ApprovalCard card={CHANGE} onAnswer={onAnswer} />);
	fireEvent.click(screen.getByRole("button", { name: "Approve" }));
	expect(screen.getByRole("alert").textContent).toMatch(/not connected/);
	fireEvent.click(screen.getByRole("button", { name: "Approve" }));
	expect(onAnswer).toHaveBeenCalledTimes(2);
});

test("a resolved card shows its outcome instead of the buttons", () => {
	const { rerender } = render(
		<ApprovalCard card={DESTRUCTIVE} decision="denied" onAnswer={() => true} />,
	);
	expect(screen.getByTestId("approval-outcome").textContent).toBe("Denied");
	expect(screen.queryByRole("button")).toBeNull();
	expect(screen.queryByRole("textbox")).toBeNull();
	rerender(<ApprovalCard card={CHANGE} decision="allowed" onAnswer={() => true} />);
	expect(screen.getByTestId("approval-outcome").textContent).toBe("Approved");
});

test("an operation with no description is titled by its name, and empty inputs say so", () => {
	render(
		<ApprovalCard card={{ ...CHANGE, title: "  ", input: {} }} onAnswer={() => true} />,
	);
	expect(screen.getByRole("heading", { name: "users_disable" })).toBeTruthy();
	expect(screen.getByText("No inputs")).toBeTruthy();
});

const BATCH: ApprovalCardData = {
	type: "permission",
	id: "call-3",
	toolName: "run_batch",
	title: "Invites someone by email to join the site with a role",
	input: {
		operation: "invitations.create",
		rows: [
			{ body: { email: "a@example.edu", name: "Ann", role: "student" } },
			{ body: { email: "b@example.edu", name: "Ben", role: "student" } },
			{ body: { email: "c@example.edu", role: "student" } },
		],
	},
	risk: "change",
	confirmText: "3",
	options: [
		{ id: "approve", label: "Approve", decision: "allowed" },
		{ id: "deny", label: "Deny", decision: "denied" },
	],
};

test("a batch card draws one numbered table row per input, under header cells and a caption", () => {
	render(<ApprovalCard card={BATCH} onAnswer={() => true} />);
	const table = screen.getByRole("table", {
		name: "3 rows for invitations.create",
	});
	expect(
		within(table)
			.getAllByRole("columnheader")
			.map((cell) => cell.textContent),
	).toEqual(["Row", "email", "name", "role"]);
	const rows = within(table).getAllByRole("row").slice(1);
	expect(rows.map((row) => row.textContent)).toEqual([
		"1a@example.eduAnnstudent",
		"2b@example.eduBenstudent",
		"3c@example.edustudent",
	]);
	expect(within(rows[0] as HTMLElement).getByRole("rowheader").textContent).toBe("1");
	expect(screen.getByText("invitations.create")).toBeTruthy();
	expect(screen.getByText(/3 rows, run one at a time/)).toBeTruthy();
	// The scrolling region is reachable by keyboard.
	expect(
		screen.getByRole("region", { name: "Rows for invitations.create" }).tabIndex,
	).toBe(0);
});

test("a change batch stays locked until its row count is typed", () => {
	const onAnswer = vi.fn(() => true);
	render(<ApprovalCard card={BATCH} onAnswer={onAnswer} autoFocus />);
	expect(screen.getByTestId("approval-risk").textContent).toBe("Change");
	const box = screen.getByLabelText("Type 3 to approve");
	const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
	expect(approve.getAttribute("aria-disabled")).toBe("true");
	for (const wrong of ["2", "30", "three", " 3"]) {
		fireEvent.change(box, { target: { value: wrong } });
		fireEvent.click(approve);
	}
	expect(onAnswer).not.toHaveBeenCalled();
	fireEvent.change(box, { target: { value: "3" } });
	expect(approve.hasAttribute("aria-disabled")).toBe(false);
	fireEvent.click(approve);
	expect(onAnswer).toHaveBeenCalledWith("approve", "3");
});

test("a field name used by two parts of the input keeps its part, and a missing field is an empty cell", () => {
	render(
		<ApprovalCard
			card={{
				...BATCH,
				confirmText: "2",
				input: {
					operation: "x.y",
					rows: [
						{ path: { id: "w-1" }, body: { id: "b-1", note: "n1" } },
						{ path: { id: "w-2" }, query: { page: 2 } },
					],
				},
			}}
			onAnswer={() => true}
		/>,
	);
	const table = screen.getByRole("table");
	expect(
		within(table)
			.getAllByRole("columnheader")
			.map((cell) => cell.textContent),
	).toEqual(["Row", "path.id", "body.id", "note", "page"]);
	expect(
		within(table)
			.getAllByRole("row")
			.slice(1)
			.map((row) => row.textContent),
	).toEqual(["1w-1b-1n1", "2w-22"]);
});

test("a destructive batch and a batch whose body is not an object both draw", () => {
	render(
		<ApprovalCard
			card={{
				...BATCH,
				risk: "destructive",
				input: { operation: "egress.add_entry", rows: [{ body: "raw" }] },
				confirmText: "1",
			}}
			onAnswer={() => true}
		/>,
	);
	expect(screen.getByTestId("approval-risk").textContent).toBe("Destructive");
	expect(
		screen.getByRole("table", { name: "1 row for egress.add_entry" }),
	).toBeTruthy();
	expect(screen.getByText("raw")).toBeTruthy();
	expect(screen.getByLabelText("Type 1 to approve")).toBeTruthy();
});

test("a resolved batch shows its outcome and no box", () => {
	render(<ApprovalCard card={BATCH} decision="allowed" onAnswer={() => true} />);
	expect(screen.getByTestId("approval-outcome").textContent).toBe("Approved");
	expect(screen.queryByRole("textbox")).toBeNull();
});

describe("a card for an action that needs a step-up proof (SPEC.md section 5.3)", () => {
	const GUARDED: ApprovalCardData = { ...CHANGE, id: "call-9", stepUp: "window" };
	let status: { needed: boolean; windowExpiresAt: string | null; passkey: boolean };

	beforeEach(() => {
		status = { needed: true, windowExpiresAt: null, passkey: false };
		stubFetch((url) => {
			if (url === "/me/step-up") return json(200, status);
			throw new Error(`unexpected ${url}`);
		});
	});
	afterEach(() => {
		setStepUpPrompt(null);
		vi.unstubAllGlobals();
	});

	test("asks for the proof while the window is closed, then approves", async () => {
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		const onAnswer = vi.fn(() => true);
		render(<ApprovalCard card={GUARDED} onAnswer={onAnswer} />);
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		await waitFor(() => expect(onAnswer).toHaveBeenCalledWith("approve", undefined));
		expect(prompt).toHaveBeenCalledWith({ kind: "window" });
	});

	test("an open window approves without asking", async () => {
		status.windowExpiresAt = new Date(Date.now() + 60_000).toISOString();
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		const onAnswer = vi.fn(() => true);
		render(<ApprovalCard card={GUARDED} onAnswer={onAnswer} />);
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		await waitFor(() => expect(onAnswer).toHaveBeenCalled());
		expect(prompt).not.toHaveBeenCalled();
	});

	test("the error region is an assertive live region, mounted before it has text", () => {
		render(<ApprovalCard card={GUARDED} onAnswer={() => true} />);
		const region = screen.getByRole("alert");
		expect(region.getAttribute("aria-live")).toBe("assertive");
		expect(region.textContent).toBe("");
	});

	test("Cancel sends nothing and says the card is still waiting", async () => {
		setStepUpPrompt(async () => false);
		const onAnswer = vi.fn(() => true);
		render(<ApprovalCard card={GUARDED} onAnswer={onAnswer} />);
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toContain("Not approved."),
		);
		expect(onAnswer).not.toHaveBeenCalled();
		// The buttons work again.
		setStepUpPrompt(async () => true);
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1));
	});

	test("a failed check says so and sends nothing", async () => {
		stubFetch(() => json(500, { code: "INTERNAL", message: "Something broke." }));
		const onAnswer = vi.fn(() => true);
		render(<ApprovalCard card={GUARDED} onAnswer={onAnswer} />);
		fireEvent.click(screen.getByRole("button", { name: "Approve" }));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe("Something broke."),
		);
		expect(onAnswer).not.toHaveBeenCalled();
	});

	test("Deny never asks", () => {
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		const onAnswer = vi.fn(() => true);
		render(<ApprovalCard card={GUARDED} onAnswer={onAnswer} />);
		fireEvent.click(screen.getByRole("button", { name: "Deny" }));
		expect(onAnswer).toHaveBeenCalledWith("reject", undefined);
		expect(prompt).not.toHaveBeenCalled();
	});
});

describe("the untrusted-text note (SPEC.md section 20.5, Cards)", () => {
	test("a card with the flag says so, and the note describes the Approve button", () => {
		render(
			<ApprovalCard card={{ ...CHANGE, untrustedNote: true }} onAnswer={() => true} />,
		);
		const note = screen.getByTestId("approval-note");
		expect(note.textContent).toBe(
			"Proposed after reading text that students wrote or their code produced. Check the inputs before you approve.",
		);
		expect(note.textContent).toBe(UNTRUSTED_NOTE_TEXT);
		expect(
			screen.getByRole("button", { name: "Approve" }).getAttribute("aria-describedby"),
		).toBe(note.id);
	});

	test("a card without the flag has no note", () => {
		render(<ApprovalCard card={CHANGE} onAnswer={() => true} />);
		expect(screen.queryByTestId("approval-note")).toBeNull();
		expect(
			screen.getByRole("button", { name: "Approve" }).getAttribute("aria-describedby"),
		).toBeNull();
	});

	test("a locked destructive card describes Approve by both its typing prompt and the note", () => {
		render(
			<ApprovalCard
				card={{ ...DESTRUCTIVE, untrustedNote: true }}
				onAnswer={() => true}
			/>,
		);
		const ids = screen
			.getByRole("button", { name: "Approve" })
			.getAttribute("aria-describedby")
			?.split(" ");
		expect(ids).toHaveLength(2);
		expect(ids).toContain(screen.getByTestId("approval-note").id);
	});
});

describe("an expired card (SPEC.md section 20.5, Cards)", () => {
	afterEach(() => vi.useRealTimers());

	test("the server's expiry hides both buttons and says to ask again, in a polite live region", async () => {
		render(
			<ApprovalCard
				card={{ ...CHANGE, untrustedNote: true }}
				expired
				onAnswer={() => true}
			/>,
		);
		const region = await screen.findByRole("status");
		await waitFor(() =>
			expect(region.textContent).toBe(
				"This approval expired. Ask again if you still want it.",
			),
		);
		expect(region.textContent).toBe(EXPIRED_CARD_TEXT);
		expect(region.getAttribute("aria-live")).toBe("polite");
		expect(screen.queryByRole("button")).toBeNull();
		// What was proposed stays readable; the warning about approving goes.
		expect(screen.getByRole("table", { name: "Inputs" })).toBeTruthy();
		expect(screen.queryByTestId("approval-note")).toBeNull();
		expect(screen.getByTestId("approval-card").getAttribute("data-expired")).toBe(
			"true",
		);
	});

	test("the card's own clock expires it at expiresAt, without moving focus", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		render(
			<ApprovalCard
				card={{ ...CHANGE, expiresAt: Date.now() + 60_000 }}
				onAnswer={() => true}
			/>,
		);
		const approve = screen.getByRole("button", { name: "Approve" });
		approve.focus();
		expect(screen.queryByRole("status")).toBeNull();
		await act(async () => {
			vi.advanceTimersByTime(59_000);
		});
		expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
		await act(async () => {
			vi.advanceTimersByTime(2_000);
		});
		expect(screen.queryByRole("button")).toBeNull();
		expect(screen.getByRole("status").textContent).toBe(EXPIRED_CARD_TEXT);
		// Nothing moved focus into the card or the message.
		expect(screen.getByTestId("approval-card").contains(document.activeElement)).toBe(
			false,
		);
	});

	test("when the card's clock takes focused buttons away, the caller is told first and can move focus on", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const seenHeld: (Element | null)[] = [];
		const onButtonsGone = vi.fn(() => {
			// Called while the button is still on the page and still focused.
			seenHeld.push(document.activeElement);
			(document.getElementById("elsewhere") as HTMLElement).focus();
		});
		render(
			<>
				<ApprovalCard
					card={{ ...CHANGE, expiresAt: Date.now() + 1_000 }}
					onButtonsGone={onButtonsGone}
					onAnswer={() => true}
				/>
				<textarea id="elsewhere" aria-label="elsewhere" />
			</>,
		);
		const approve = screen.getByRole("button", { name: "Approve" });
		approve.focus();
		await act(async () => {
			vi.advanceTimersByTime(1_500);
		});
		expect(onButtonsGone).toHaveBeenCalledTimes(1);
		expect(seenHeld).toEqual([approve]);
		expect(screen.queryByRole("button")).toBeNull();
		expect(document.activeElement).toBe(screen.getByLabelText("elsewhere"));
	});

	test("the caller is not told when focus was not on the buttons", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const onButtonsGone = vi.fn();
		render(
			<ApprovalCard
				card={{ ...CHANGE, expiresAt: Date.now() + 1_000 }}
				onButtonsGone={onButtonsGone}
				autoFocus
				onAnswer={() => true}
			/>,
		);
		await act(async () => {
			vi.advanceTimersByTime(1_500);
		});
		expect(onButtonsGone).not.toHaveBeenCalled();
		// The heading is not removed, so it keeps focus.
		expect(document.activeElement).toBe(screen.getByRole("heading"));
	});

	test("the expired text stays one element when the server then says so too", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const card = { ...CHANGE, expiresAt: Date.now() + 1_000 };
		const { rerender } = render(<ApprovalCard card={card} onAnswer={() => true} />);
		await act(async () => {
			vi.advanceTimersByTime(1_500);
		});
		const region = screen.getByTestId("approval-expired");
		expect(region.textContent).toBe(EXPIRED_CARD_TEXT);
		rerender(<ApprovalCard card={card} expired onAnswer={() => true} />);
		expect(screen.getByTestId("approval-expired")).toBe(region);
		expect(region.textContent).toBe(EXPIRED_CARD_TEXT);
	});

	test("a card already past its time shows the text at once", async () => {
		render(
			<ApprovalCard
				card={{ ...CHANGE, expiresAt: Date.now() - 1 }}
				onAnswer={() => true}
			/>,
		);
		await waitFor(() =>
			expect(screen.getByRole("status").textContent).toBe(EXPIRED_CARD_TEXT),
		);
		expect(screen.queryByRole("button")).toBeNull();
	});

	test("a card answered before its time keeps its outcome and its timer is dropped", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		render(
			<ApprovalCard
				card={{ ...CHANGE, expiresAt: Date.now() + 1_000 }}
				decision="allowed"
				onAnswer={() => true}
			/>,
		);
		act(() => {
			vi.advanceTimersByTime(5_000);
		});
		expect(screen.getByTestId("approval-outcome").textContent).toBe("Approved");
		expect(screen.queryByTestId("approval-expired")).toBeNull();
	});

	test("a card with no expiresAt never lapses here", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		render(<ApprovalCard card={CHANGE} onAnswer={() => true} />);
		act(() => {
			vi.advanceTimersByTime(24 * 60 * 60_000);
		});
		expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
	});

	test("a time too far off for a timer is left to the server", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		render(
			<ApprovalCard
				card={{ ...CHANGE, expiresAt: Date.now() + 2 ** 31 }}
				onAnswer={() => true}
			/>,
		);
		expect(vi.getTimerCount()).toBe(0);
		expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
	});
});
