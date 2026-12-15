/** The change-password form (SPEC.md sections 5.3 and 25.8). */
import type { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../test-utils.js";
import {
	ChangePasswordForm,
	checkPasswords,
	NEW_PASSWORD_HINT,
} from "./ChangePasswordForm.js";

afterEach(() => vi.unstubAllGlobals());

const GOOD = "correct horse battery staple";

function fill(current: string, next: string, confirm = next) {
	fireEvent.change(screen.getByLabelText("Current password"), {
		target: { value: current },
	});
	fireEvent.change(screen.getByLabelText("New password"), { target: { value: next } });
	fireEvent.change(screen.getByLabelText("New password again"), {
		target: { value: confirm },
	});
	fireEvent.click(screen.getByRole("button", { name: "Change password" }));
}

test("the rules: 15 characters, at most 72 bytes, different, typed twice", () => {
	expect(checkPasswords("", GOOD, GOOD)).toEqual({
		current: "Enter your current password.",
	});
	expect(checkPasswords("old", "short", "short").next).toBe(
		"Use at least 15 characters.",
	);
	expect(checkPasswords("old", "é".repeat(40), "é".repeat(40)).next).toMatch(
		/at most 72 bytes/,
	);
	expect(checkPasswords(GOOD, GOOD, GOOD).next).toBe(
		"Choose a password different from the current one.",
	);
	expect(checkPasswords("old", GOOD, `${GOOD}x`)).toEqual({
		confirm: "The two new passwords do not match.",
	});
	expect(checkPasswords("old", GOOD, GOOD)).toEqual({});
});

test("a short password is refused before sending, with the rule on the field", async () => {
	const fetch = stubFetch(() => json(500, {}));
	renderWithQuery(<ChangePasswordForm idPrefix="t" onChanged={() => {}} />);
	const next = screen.getByLabelText("New password");
	expect(next.getAttribute("aria-describedby")).toContain("t-next-hint");
	expect(screen.getByText(NEW_PASSWORD_HINT)).toBeTruthy();

	fill("old password", "short");

	expect(document.activeElement).toBe(next);
	expect(next.getAttribute("aria-invalid")).toBe("true");
	expect(screen.getByText("Use at least 15 characters.").id).toBe("t-next-err");
	expect(fetch).not.toHaveBeenCalled();
});

test("a wrong current password is shown on that field and it keeps focus", async () => {
	stubFetch(() =>
		json(403, {
			code: "WRONG_PASSWORD",
			message: "The current password is not right.",
		}),
	);
	const onChanged = vi.fn();
	renderWithQuery(<ChangePasswordForm idPrefix="t" onChanged={onChanged} />);

	fill("not it", GOOD);

	const current = screen.getByLabelText("Current password");
	await waitFor(() => expect(current.getAttribute("aria-invalid")).toBe("true"));
	expect(document.activeElement).toBe(current);
	expect(screen.getByText("The current password is not right.").id).toBe(
		"t-current-err",
	);
	expect(onChanged).not.toHaveBeenCalled();
});

test("too many tries is announced as an alert", async () => {
	stubFetch(() =>
		json(429, { code: "RATE_LIMITED", message: "Too many wrong passwords." }),
	);
	renderWithQuery(<ChangePasswordForm idPrefix="t" onChanged={() => {}} />);
	fill("not it", GOOD);
	expect((await screen.findByRole("alert")).textContent).toBe(
		"Too many wrong passwords.",
	);
});

test("a good change sends both passwords once, clears the form and reports back", async () => {
	const fetch = stubFetch(() => new Response(null, { status: 204 }));
	const onChanged = vi.fn();
	renderWithQuery(<ChangePasswordForm idPrefix="t" onChanged={onChanged} />);

	fill("the old one-time pw", GOOD);

	await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
	expect(fetch).toHaveBeenCalledTimes(1);
	const [url, init] = fetch.mock.calls[0] ?? [];
	expect(url).toBe("/me/password");
	expect(init?.method).toBe("POST");
	expect(JSON.parse(String(init?.body))).toEqual({
		currentPassword: "the old one-time pw",
		newPassword: GOOD,
	});
	expect((screen.getByLabelText("New password") as HTMLInputElement).value).toBe("");
});

test("the 15-character minimum counts characters, not UTF-16 units", () => {
	// Eight emoji are 16 UTF-16 units but only 8 characters.
	const emoji = "\u{1F600}".repeat(8);
	expect(checkPasswords("old", emoji, emoji).next).toBe("Use at least 15 characters.");
	const fifteen = "\u{1F600}".repeat(15);
	expect(checkPasswords("old", fifteen, fifteen)).toEqual({});
});

// On the forced page the field names the one-time password.
test("the one-time form labels the current field for both and asks for either", async () => {
	stubFetch(() => new Response(null, { status: 204 }));
	renderWithQuery(
		<ChangePasswordForm idPrefix="t" oneTime={true} onChanged={vi.fn()} />,
	);
	const current = screen.getByLabelText("Current or one-time password");
	expect(screen.queryByLabelText("Current password")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Change password" }));
	await waitFor(() => expect(current.getAttribute("aria-invalid")).toBe("true"));
	expect(screen.getByText("Enter your current or one-time password.")).toBeTruthy();
});

/** Everything the mutation cache still holds, as one string. */
function heldByMutations(client: QueryClient): string {
	return client
		.getMutationCache()
		.getAll()
		.map(
			(mutation) =>
				JSON.stringify(mutation.state.variables ?? null) +
				JSON.stringify(mutation.state.data ?? null),
		)
		.join("");
}

describe("passwords leave the mutation cache (SPEC.md section 24.1)", () => {
	const OLD = "the-old-dummy-password";

	test("after a good change neither password is held", async () => {
		stubFetch(() => new Response(null, { status: 204 }));
		const onChanged = vi.fn();
		const client = renderWithQuery(
			<ChangePasswordForm idPrefix="t" onChanged={onChanged} />,
		);
		fill(OLD, GOOD);
		await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
		await waitFor(() => {
			const held = heldByMutations(client);
			expect(held).not.toContain(OLD);
			expect(held).not.toContain(GOOD);
		});
	});

	test("after a refusal neither password is held, and the error still shows", async () => {
		stubFetch(() =>
			json(429, { code: "RATE_LIMITED", message: "Too many wrong passwords." }),
		);
		const client = renderWithQuery(
			<ChangePasswordForm idPrefix="t" onChanged={() => {}} />,
		);
		fill(OLD, GOOD);
		expect((await screen.findByRole("alert")).textContent).toBe(
			"Too many wrong passwords.",
		);
		await waitFor(() => {
			const held = heldByMutations(client);
			expect(held).not.toContain(OLD);
			expect(held).not.toContain(GOOD);
		});
	});

	test("a wrong current password is held nowhere after it is shown on its field", async () => {
		stubFetch(() =>
			json(403, {
				code: "WRONG_PASSWORD",
				message: "The current password is not right.",
			}),
		);
		const client = renderWithQuery(
			<ChangePasswordForm idPrefix="t" onChanged={() => {}} />,
		);
		fill(OLD, GOOD);
		await screen.findByText("The current password is not right.");
		await waitFor(() => expect(heldByMutations(client)).not.toContain(OLD));
	});

	test("leaving the page mid-request drops both passwords once the request ends", async () => {
		let finish: () => void = () => {};
		stubFetch(
			() =>
				new Promise<Response>((resolve) => {
					finish = () => resolve(new Response(null, { status: 204 }));
				}),
		);
		const client = renderWithQuery(
			<ChangePasswordForm idPrefix="t" onChanged={() => {}} />,
		);
		fill(OLD, GOOD);
		await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(1));
		cleanup();
		finish();
		await waitFor(() => expect(client.getMutationCache().getAll()).toHaveLength(0));
	});
});
