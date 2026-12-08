/** The step-up dialog and the retry it drives (SPEC.md section 5.3). */
import type { StepUpNeed } from "@portikus/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { request, StepUpCancelledError, sendJson } from "../api/request.js";
import { setStepUpPrompt } from "../api/stepUpPrompt.js";
import { json, renderWithQuery, stubFetch } from "../test-utils.js";
import { StepUpDialog, StepUpProvider, stepUpReason } from "./StepUpDialog.js";
import { confirmFirst, windowOpen } from "./stepUpStatus.js";

vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => true,
	startAuthentication: vi.fn(async () => ({
		id: "cred",
		rawId: "cred",
		type: "public-key",
	})),
}));

const PROVED = { windowExpiresAt: "2026-12-04T10:30:00.000Z", purpose: null };

let calls: { url: string; method: string; body: unknown }[];
let passkey: boolean;
let status: { needed: boolean; windowExpiresAt: string | null; passkey: boolean };
let promoted: number;
/** While set, the proof request waits for it, so the dialog stays pending. */
let hold: Promise<void> | null;

beforeEach(() => {
	calls = [];
	passkey = false;
	promoted = 0;
	hold = null;
	status = { needed: true, windowExpiresAt: null, passkey: false };
	stubFetch(async (url, init) => {
		const method = init?.method ?? "GET";
		const body = init?.body ? JSON.parse(String(init.body)) : null;
		calls.push({ url, method, body });
		if (url === "/me/second-factor")
			return json(200, {
				factors: passkey
					? [
							{
								id: "44444444-4444-4444-8444-444444444444",
								kind: "webauthn",
								label: "Laptop",
								createdAt: "2026-11-01T10:00:00.000Z",
								lastUsedAt: null,
							},
						]
					: [],
				recoveryCodesLeft: 10,
			});
		if (url === "/me/step-up" && method === "GET") return json(200, status);
		if (url === "/me/step-up/passkey/start")
			return json(200, { challenge: "c", rpId: "x" });
		if (url === "/me/step-up") {
			if (hold) await hold;
			if (body.code === "000000")
				return json(403, { code: "WRONG_CODE", message: "That code is not right." });
			return json(200, { ...PROVED, purpose: body.purpose ?? null });
		}
		if (url === "/admin/users/u1/promote") {
			promoted += 1;
			if (calls.filter((call) => call.url === "/me/step-up").length === 0)
				return json(403, {
					code: "STEP_UP_REQUIRED",
					message: "Confirm it's you first.",
					stepUp: { kind: "window" },
				});
			return json(200, { ok: true });
		}
		throw new Error(`unexpected ${method} ${url}`);
	});
});

afterEach(() => setStepUpPrompt(null));

function codeField() {
	return screen.getByLabelText(/Two-step sign-in code/);
}

test("says why it asks, for the window and for each every-time action", () => {
	expect(stepUpReason({ kind: "window" })).toMatch(
		/^For your security, confirm it's you before making this change\..*30 minutes/,
	);
	expect(stepUpReason({ kind: "every_time", purpose: "backup_key_export" })).toMatch(
		/before exporting the backup key.*asks each time/,
	);
	expect(stepUpReason({ kind: "every_time", purpose: "root_shell" })).toMatch(
		/before opening a root shell/,
	);
	// Each incident purpose names its own action, never the root shell's.
	const named: [StepUpNeed, RegExp][] = [
		[
			{ kind: "every_time", purpose: "audit_export" },
			/before downloading the audit trail/,
		],
		[
			{ kind: "every_time", purpose: "audit_hold" },
			/before changing the audit retention hold/,
		],
		[{ kind: "every_time", purpose: "end_sessions" }, /before ending every session/],
		[{ kind: "every_time", purpose: "staff_only" }, /before changing staff-only mode/],
	];
	for (const [need, pattern] of named) {
		const reason = stepUpReason(need);
		expect(reason).toMatch(pattern);
		expect(reason).toMatch(/asks each time/);
		expect(reason).not.toMatch(/root shell/);
	}
});

test("an empty code is refused on the field, and nothing is sent", async () => {
	const onDone = vi.fn();
	renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
	fireEvent.click(screen.getByTestId("dialog-confirm"));
	await waitFor(() => expect(codeField().getAttribute("aria-invalid")).toBe("true"));
	expect(document.body.textContent).toContain(
		"Enter a code from your authenticator app",
	);
	expect(document.activeElement).toBe(codeField());
	expect(calls.some((call) => call.url === "/me/step-up")).toBe(false);
	expect(onDone).not.toHaveBeenCalled();
});

test("a wrong code stays on the field with the server's words", async () => {
	const onDone = vi.fn();
	renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
	fireEvent.change(codeField(), { target: { value: "000000" } });
	fireEvent.keyDown(codeField(), { key: "Enter" });
	await waitFor(() => expect(codeField().getAttribute("aria-invalid")).toBe("true"));
	expect(document.body.textContent).toContain("That code is not right.");
	expect(document.activeElement).toBe(codeField());
	expect(onDone).not.toHaveBeenCalled();
});

test("a right code sends the purpose with it and reports the proof", async () => {
	const onDone = vi.fn();
	renderWithQuery(
		<StepUpDialog
			need={{ kind: "every_time", purpose: "backup_key_export" }}
			onDone={onDone}
		/>,
	);
	expect(screen.getByRole("alertdialog", { name: "Confirm it's you" })).toBeDefined();
	fireEvent.change(codeField(), { target: { value: " 123456 " } });
	fireEvent.click(screen.getByTestId("dialog-confirm"));
	await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
	expect(calls.find((call) => call.url === "/me/step-up")?.body).toEqual({
		purpose: "backup_key_export",
		code: "123456",
	});
});

test("a passkey proves it when the account has one", async () => {
	passkey = true;
	const onDone = vi.fn();
	renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
	fireEvent.click(await screen.findByTestId("step-up-passkey"));
	await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
	expect(calls.find((call) => call.url === "/me/step-up")?.body).toEqual({
		credential: { id: "cred", rawId: "cred", type: "public-key" },
	});
});

test("Escape cancels", async () => {
	const onDone = vi.fn();
	renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
	fireEvent.keyDown(codeField(), { key: "Escape" });
	await waitFor(() => expect(onDone).toHaveBeenCalledWith(false));
});

test("Escape pressed on the page, with focus outside the dialog, cancels once", async () => {
	const onDone = vi.fn();
	renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
	fireEvent.keyDown(document.body, { key: "Escape" });
	fireEvent.keyDown(document.body, { key: "Escape" });
	expect(onDone).toHaveBeenCalledTimes(1);
	expect(onDone).toHaveBeenCalledWith(false);
});

describe("while the proof is being checked", () => {
	function cancelButton() {
		return screen.getByRole("button", { name: "Cancel" });
	}

	test("a code leaves Cancel and Escape doing nothing, and says why", async () => {
		let release = () => {};
		hold = new Promise((resolve) => {
			release = resolve;
		});
		const onDone = vi.fn();
		renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
		fireEvent.change(codeField(), { target: { value: "123456" } });
		fireEvent.click(screen.getByTestId("dialog-confirm"));
		await waitFor(() =>
			expect(cancelButton().getAttribute("aria-disabled")).toBe("true"),
		);
		expect(screen.getByTestId("dialog-cancel-disabled-reason").textContent).toBe(
			"Checking your code…",
		);
		expect(cancelButton().getAttribute("aria-describedby")).toBe(
			screen.getByTestId("dialog-cancel-disabled-reason").id,
		);
		fireEvent.click(cancelButton());
		fireEvent.keyDown(codeField(), { key: "Escape" });
		expect(onDone).not.toHaveBeenCalled();
		release();
		await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
		expect(onDone).toHaveBeenCalledTimes(1);
	});

	test("a passkey does the same, and cannot be started twice", async () => {
		passkey = true;
		let release = () => {};
		hold = new Promise((resolve) => {
			release = resolve;
		});
		const onDone = vi.fn();
		renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
		const button = await screen.findByTestId("step-up-passkey");
		fireEvent.click(button);
		await waitFor(() =>
			expect(cancelButton().getAttribute("aria-disabled")).toBe("true"),
		);
		expect(screen.getByTestId("dialog-confirm").getAttribute("aria-busy")).toBe("true");
		fireEvent.click(button);
		fireEvent.click(screen.getByTestId("dialog-confirm"));
		fireEvent.click(cancelButton());
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(onDone).not.toHaveBeenCalled();
		release();
		await waitFor(() => expect(onDone).toHaveBeenCalledWith(true));
		expect(onDone).toHaveBeenCalledTimes(1);
		expect(
			calls.filter((call) => call.url === "/me/step-up" && call.method === "POST"),
		).toHaveLength(1);
	});

	test("a failed passkey frees Cancel again", async () => {
		passkey = true;
		const { startAuthentication } = await import("@simplewebauthn/browser");
		vi.mocked(startAuthentication).mockRejectedValueOnce(new Error("cancelled"));
		const onDone = vi.fn();
		renderWithQuery(<StepUpDialog need={{ kind: "window" }} onDone={onDone} />);
		fireEvent.click(await screen.findByTestId("step-up-passkey"));
		await waitFor(() =>
			expect(cancelButton().getAttribute("aria-disabled")).toBeNull(),
		);
		fireEvent.keyDown(document.body, { key: "Escape" });
		expect(onDone).toHaveBeenCalledWith(false);
	});
});

test("the provider asks for a refused action's proof, then the action runs once more", async () => {
	renderWithQuery(<StepUpProvider>{null}</StepUpProvider>);
	const done = sendJson(z.object({ ok: z.boolean() }), "/admin/users/u1/promote", {});
	fireEvent.change(await screen.findByLabelText(/Two-step sign-in code/), {
		target: { value: "123456" },
	});
	fireEvent.click(screen.getByTestId("dialog-confirm"));
	await expect(done).resolves.toEqual({ ok: true });
	expect(promoted).toBe(2);
	await waitFor(() => expect(screen.queryByTestId("step-up-dialog")).toBeNull());
});

test("Cancel in the provider's dialog leaves the action undone", async () => {
	renderWithQuery(<StepUpProvider>{null}</StepUpProvider>);
	const done = sendJson(
		z.object({ ok: z.boolean() }),
		"/admin/users/u1/promote",
		{},
	).catch((error) => error);
	fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
	expect(await done).toBeInstanceOf(StepUpCancelledError);
	expect(promoted).toBe(1);
});

test("windowOpen holds only until the window's end", () => {
	const at = "2026-12-04T10:30:00.000Z";
	const s = { needed: true, windowExpiresAt: at, passkey: false };
	expect(windowOpen(s, Date.parse(at) - 1)).toBe(true);
	expect(windowOpen(s, Date.parse(at))).toBe(false);
	expect(windowOpen({ ...s, windowExpiresAt: null })).toBe(false);
	expect(windowOpen(undefined)).toBe(false);
});

describe("confirmFirst", () => {
	test("a session that owes no proof is never asked", async () => {
		status = { needed: false, windowExpiresAt: null, passkey: false };
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		await confirmFirst("root_shell");
		await confirmFirst();
		expect(prompt).not.toHaveBeenCalled();
	});

	test("an open window skips the ask, but not for an every-time action", async () => {
		status = {
			needed: true,
			windowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
			passkey: false,
		};
		const prompt = vi.fn(async () => true);
		setStepUpPrompt(prompt);
		await confirmFirst();
		expect(prompt).not.toHaveBeenCalled();
		await confirmFirst("backup_key_export");
		expect(prompt).toHaveBeenCalledWith({
			kind: "every_time",
			purpose: "backup_key_export",
		});
	});

	test("a closed window asks, and Cancel throws", async () => {
		setStepUpPrompt(async () => false);
		await expect(confirmFirst()).rejects.toBeInstanceOf(StepUpCancelledError);
	});

	test("with nothing to ask it goes on, and the server decides", async () => {
		await expect(confirmFirst("root_shell")).resolves.toBeUndefined();
		await expect(request(z.unknown(), "/me/step-up")).resolves.toEqual(status);
	});
});
