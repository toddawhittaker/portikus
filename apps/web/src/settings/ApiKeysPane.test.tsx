/** Settings, API keys (SPEC.md sections 24.8 and 24.13). */
import type { QueryClient } from "@tanstack/react-query";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../test-utils.js";
import { ApiKeysPane } from "./ApiKeysPane.js";
import { defaultPeriod } from "./CreateApiKeyForm.js";
import { newPeriodText } from "./RotateApiKeyDialog.js";

vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => true,
	startAuthentication: vi.fn(async () => ({
		id: "cred",
		rawId: "cred",
		type: "public-key",
	})),
}));

const ACTIVE = {
	id: "11111111-1111-4111-8111-111111111111",
	name: "Claude on my laptop",
	prefix: "portikus_aaaa",
	scope: "read",
	periodDays: 30,
	state: "active",
	createdAt: "2026-11-01T10:00:00.000Z",
	expiresAt: "2026-12-01T10:00:00.000Z",
	lastUsedAt: null,
	revokedAt: null,
};
const REVOKED = {
	...ACTIVE,
	id: "22222222-2222-4222-8222-222222222222",
	name: "Old key",
	prefix: "portikus_bbbb",
	state: "revoked",
	revokedAt: "2026-11-10T10:00:00.000Z",
};
const SECRET = "portikus_cccc_the-secret-shown-once";

let keys: object[];
let periods: (number | null)[];
let calls: { url: string; method: string; body: unknown }[];
/** What GET /me/api-keys/:id/staff-changes lists, and what a revoke answers. */
let staffChanges: object[];
let revokeAnswer: object;
let staffFails: boolean;
/** GET /me/step-up; null answers 404, as before the route existed. */
let stepUpWindow: string | null;

beforeEach(() => {
	keys = [ACTIVE, REVOKED];
	periods = [30];
	calls = [];
	staffChanges = [];
	revokeAnswer = { affected: 1 };
	staffFails = false;
	stepUpWindow = null;
	stubFetch((url, init) => {
		const method = init?.method ?? "GET";
		const body = init?.body ? JSON.parse(String(init.body)) : null;
		calls.push({ url, method, body });
		if (url === "/me/api-keys" && method === "GET") return json(200, { keys, periods });
		if (url === "/me/step-up")
			return json(200, { needed: true, windowExpiresAt: stepUpWindow, passkey: false });
		if (url === "/me/api-keys" && method === "POST") {
			if (body.code === "000000")
				return json(403, { code: "WRONG_CODE", message: "That code is not right." });
			const key = {
				...ACTIVE,
				id: "33333333-3333-4333-8333-333333333333",
				name: body.name,
				prefix: "portikus_cccc",
			};
			keys = [key, ...keys];
			return json(201, { key, secret: SECRET });
		}
		if (url === "/me/second-factor")
			return json(200, {
				factors: [
					{
						id: "44444444-4444-4444-8444-444444444444",
						kind: "webauthn",
						label: "Laptop",
						createdAt: ACTIVE.createdAt,
						lastUsedAt: null,
					},
				],
				recoveryCodesLeft: 5,
			});
		if (url === "/me/api-keys/passkey/start")
			return json(200, { challenge: "abc", rpId: "x" });
		if (url === `/me/api-keys/${ACTIVE.id}/renew`)
			return json(200, { ...ACTIVE, expiresAt: "2027-01-01T10:00:00.000Z" });
		if (url === `/me/api-keys/${ACTIVE.id}/rotate` && body?.code === "000000")
			return json(403, { code: "WRONG_CODE", message: "That code is not right." });
		if (url === `/me/api-keys/${ACTIVE.id}/rotate`)
			return json(200, {
				key: { ...ACTIVE, prefix: "portikus_dddd" },
				secret: "portikus_dddd_new",
			});
		if (url === `/me/api-keys/${ACTIVE.id}/staff-changes`) {
			return staffFails
				? json(500, { code: "INTERNAL", message: "Could not check." })
				: json(200, { changes: staffChanges });
		}
		if (url === `/me/api-keys/${ACTIVE.id}/revoke`) {
			keys = [
				{ ...ACTIVE, state: "revoked", revokedAt: "2026-11-15T10:00:00.000Z" },
				REVOKED,
			];
			return json(200, revokeAnswer);
		}
		throw new Error(`unexpected request to ${method} ${url}`);
	});
});

afterEach(() => vi.unstubAllGlobals());

/** Open the create form once the list has loaded and the button is live. */
async function openCreate() {
	const button = await screen.findByRole("button", { name: "Create an API key" });
	await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
	fireEvent.click(button);
}

function row(prefix: string) {
	return within(screen.getByTestId(`api-key-${prefix}`));
}

test("each key shows its name, prefix, access, state, expiry and last use", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_aaaa");
	const active = row("portikus_aaaa");
	expect(active.getByText("Claude on my laptop")).toBeDefined();
	expect(active.getByText("portikus_aaaa")).toBeDefined();
	expect(active.getByText("Read")).toBeDefined();
	expect(active.getByTestId("api-key-state").textContent).toBe("Active");
	expect(active.getByText("Never used")).toBeDefined();
	expect(active.getByRole("button", { name: "Renew" })).toBeDefined();
	expect(
		active.getByRole("button", { name: "Renew with a new secret…" }),
	).toBeDefined();
	// The buttons carry the key's name, so a screen reader knows which key.
	expect(
		active.getByRole("button", { name: "Revoke…" }).getAttribute("aria-describedby"),
	).toBe(`api-key-row-${ACTIVE.id}`);
});

test("a revoked key keeps no actions: it can never be renewed", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_bbbb");
	const revoked = row("portikus_bbbb");
	expect(revoked.getByTestId("api-key-state").textContent).toBe("Revoked");
	expect(revoked.queryAllByRole("button")).toHaveLength(0);
	expect(revoked.getByTestId("api-key-expiry").textContent).toMatch(/^Revoked /);
});

test("an account with one period is told it, not offered a choice", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await openCreate();
	expect(screen.getByTestId("api-key-period-fixed").textContent).toContain("30 days");
	expect(screen.queryByRole("group", { name: "Expires after" })).toBeNull();
	// Read is the default access.
	expect(
		(screen.getByRole("radio", { name: /^Read/ }) as HTMLInputElement).checked,
	).toBe(true);
});

test("an account offered several periods chooses one, 30 days by default", async () => {
	periods = [7, 30, 90, null];
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await openCreate();
	const group = screen.getByRole("group", { name: "Expires after" });
	const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
	expect(radios.map((radio) => radio.labels?.[0]?.textContent)).toEqual([
		"7 days",
		"30 days",
		"90 days",
		"Never",
	]);
	expect(radios[1]?.checked).toBe(true);
});

test("the default period follows what the API offers", () => {
	expect(defaultPeriod([7, 30, 90, null])).toBe(30);
	expect(defaultPeriod([30])).toBe(30);
	expect(defaultPeriod([7, 90])).toBe(7);
});

test("creating shows the secret once with a Claude Code command, then it is gone", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await openCreate();
	// A blank name is refused at the field.
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true");
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Codex" } });
	fireEvent.click(screen.getByRole("radio", { name: /^Write/ }));
	fireEvent.click(screen.getByTestId("api-key-create-submit"));

	const secret = await screen.findByTestId("api-key-secret");
	await waitFor(() => expect(document.activeElement?.id).toBe("api-key-secret-title"));
	expect(within(secret).getByTestId("api-key-secret-value").textContent).toBe(SECRET);
	expect(secret.textContent).toContain("only time Portikus shows it");
	const command = within(secret).getByTestId("api-key-claude-command").textContent;
	expect(command).toBe(
		`read -rs PORTIKUS_KEY && claude mcp add --transport http portikus ${window.location.origin}/mcp --header "Authorization: Bearer $PORTIKUS_KEY"; unset PORTIKUS_KEY`,
	);
	expect(command).not.toContain(SECRET);
	expect(secret.textContent).toContain("paste the key");
	expect(calls.find((call) => call.method === "POST")?.body).toEqual({
		name: "Codex",
		scope: "write",
		periodDays: 30,
	});

	fireEvent.click(screen.getByTestId("api-key-secret-done"));
	expect(screen.queryByTestId("api-key-secret")).toBeNull();
	expect(document.body.textContent).not.toContain(SECRET);
});

test("Copy command puts a command without the key on the clipboard; Copy secret copies the key", async () => {
	const writeText = vi.fn(async (_text: string) => {});
	vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await openCreate();
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Codex" } });
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	const secret = await screen.findByTestId("api-key-secret");
	fireEvent.click(within(secret).getByRole("button", { name: "Copy command" }));
	await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
	expect(String(writeText.mock.calls[0]?.[0])).toContain("read -rs PORTIKUS_KEY");
	expect(String(writeText.mock.calls[0]?.[0])).not.toContain(SECRET);
	fireEvent.click(within(secret).getByTestId("api-key-copy"));
	await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(SECRET));
});

test("the Claude Code steps say to run the command first, then copy the secret at the idle prompt", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await openCreate();
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Codex" } });
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	const steps = (await screen.findByTestId("api-key-claude-steps")).textContent ?? "";
	// Copying the secret first and the command second would paste the command at the hidden prompt.
	expect(steps).toMatch(
		/Copy the command.*looks idle.*waiting for the key.*Copy secret above.*paste the key/s,
	);
	expect(steps).toContain("stays out of your shell history");
});

test("a Dex local-password account sends its code with the new key", async () => {
	periods = [7, 30, 90, null];
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
	await openCreate();
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "CI" } });
	fireEvent.click(screen.getByRole("radio", { name: "Never" }));
	// No code yet: refused at the code field, nothing sent.
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	const code = screen.getByLabelText("Two-step sign-in code");
	expect(code.getAttribute("aria-invalid")).toBe("true");
	expect(calls.some((call) => call.method === "POST")).toBe(false);

	// A wrong code is reported at the field.
	fireEvent.change(code, { target: { value: "000000" } });
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	await waitFor(() =>
		expect(
			screen.getByLabelText("Two-step sign-in code").getAttribute("aria-invalid"),
		).toBe("true"),
	);
	expect(document.body.textContent).toContain("That code is not right.");

	fireEvent.change(code, { target: { value: "123456" } });
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	await screen.findByTestId("api-key-secret");
	expect(calls.filter((call) => call.method === "POST").at(-1)?.body).toEqual({
		name: "CI",
		scope: "read",
		periodDays: null,
		code: "123456",
	});
});

test("a Dex local-password account with a passkey can use it instead of a code", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
	await openCreate();
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Laptop" } });
	fireEvent.click(await screen.findByTestId("api-key-passkey"));
	await screen.findByTestId("api-key-secret");
	expect(calls.some((call) => call.url === "/me/api-keys/passkey/start")).toBe(true);
	const post = calls.filter(
		(call) => call.url === "/me/api-keys" && call.method === "POST",
	);
	expect(post.at(-1)?.body).toMatchObject({
		name: "Laptop",
		credential: { id: "cred" },
	});
});

test("Renew keeps the secret and announces the new expiry", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_aaaa");
	fireEvent.click(row("portikus_aaaa").getByRole("button", { name: "Renew" }));
	await waitFor(() =>
		expect(screen.getByTestId("api-keys-status").textContent).toContain(
			"Claude on my laptop renewed. It now expires",
		),
	);
	expect(screen.queryByTestId("api-key-secret")).toBeNull();
});

test("Renew with a new secret confirms with the prefix and last use, then shows the new secret", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_aaaa");
	fireEvent.click(
		row("portikus_aaaa").getByRole("button", { name: "Renew with a new secret…" }),
	);
	const confirm = await screen.findByTestId("api-key-rotate-confirm");
	expect(confirm.textContent).toContain("portikus_aaaa");
	expect(confirm.textContent).toContain("last used never");
	expect(confirm.textContent).toContain("old secret stops working");
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Renew with a new secret" }),
	);
	const secret = await screen.findByTestId("api-key-secret");
	expect(within(secret).getByTestId("api-key-secret-value").textContent).toBe(
		"portikus_dddd_new",
	);
	expect(secret.textContent).toContain("The old secret has stopped working.");
});

test("Revoke confirms that it cannot be undone, and the key loses its actions", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_aaaa");
	fireEvent.click(row("portikus_aaaa").getByRole("button", { name: "Revoke…" }));
	const confirm = await screen.findByTestId("api-key-revoke-confirm");
	expect(confirm.textContent).toContain("can never be renewed");
	expect(confirm.textContent).toContain("cannot be undone");
	fireEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
	await waitFor(() =>
		expect(row("portikus_aaaa").getByTestId("api-key-state").textContent).toBe(
			"Revoked",
		),
	);
	// An administrator-less pane asks for no list and sends nothing to undo.
	expect(calls.some((call) => call.url.endsWith("/staff-changes"))).toBe(false);
	expect(calls.find((call) => call.url.endsWith("/revoke"))?.body).toEqual({
		undo: [],
	});
	expect(row("portikus_aaaa").queryAllByRole("button")).toHaveLength(0);
	expect(screen.getByTestId("api-keys-status").textContent).toBe(
		"Claude on my laptop revoked.",
	);
});

test("no keys yet says so", async () => {
	keys = [];
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	expect((await screen.findByTestId("api-keys-empty")).textContent).toBe(
		"You have no API keys yet.",
	);
});

function rotateCalls() {
	return calls.filter((call) => call.url.endsWith("/rotate"));
}

async function openRotate() {
	await screen.findByTestId("api-key-portikus_aaaa");
	fireEvent.click(
		row("portikus_aaaa").getByRole("button", { name: "Renew with a new secret…" }),
	);
	return screen.findByTestId("api-key-rotate-confirm");
}

test("an SSO account renews with a new secret without a second-factor step", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	const confirm = await openRotate();
	expect(within(confirm).queryByLabelText("Two-step sign-in code")).toBeNull();
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Renew with a new secret" }),
	);
	await screen.findByTestId("api-key-secret");
	expect(rotateCalls().map((call) => call.body)).toEqual([{}]);
});

test("a Dex local-password account proves a code to renew with a new secret", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
	const confirm = await openRotate();
	const code = within(confirm).getByLabelText("Two-step sign-in code");
	// No code: refused at the field, nothing sent, and the confirm stays open.
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Renew with a new secret" }),
	);
	expect(code.getAttribute("aria-invalid")).toBe("true");
	expect(rotateCalls()).toHaveLength(0);

	fireEvent.change(code, { target: { value: "000000" } });
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Renew with a new secret" }),
	);
	await waitFor(() =>
		expect(within(confirm).getByText("That code is not right.")).toBeDefined(),
	);
	expect(screen.getByTestId("api-key-rotate-confirm")).toBe(confirm);

	fireEvent.change(code, { target: { value: "123456" } });
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Renew with a new secret" }),
	);
	await screen.findByTestId("api-key-secret");
	expect(rotateCalls().at(-1)?.body).toEqual({ code: "123456" });
});

test("a Dex local-password account can renew with a new secret using its passkey", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
	const confirm = await openRotate();
	fireEvent.click(await within(confirm).findByTestId("api-key-rotate-passkey"));
	await screen.findByTestId("api-key-secret");
	expect(calls.some((call) => call.url === "/me/api-keys/passkey/start")).toBe(true);
	expect(rotateCalls().at(-1)?.body).toMatchObject({ credential: { id: "cred" } });
});

test("the confirm says whether the new secret starts a fresh period", () => {
	expect(newPeriodText(30)).toBe("It starts a fresh 30-day period");
	expect(newPeriodText(null)).toBe("It still never expires");
});

test("the secret heading is described by the only-time-shown warning", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await openCreate();
	fireEvent.change(screen.getByLabelText("Name"), { target: { value: "CI" } });
	fireEvent.click(screen.getByTestId("api-key-create-submit"));
	const secret = await screen.findByTestId("api-key-secret");
	const heading = within(secret).getByRole("heading", { name: /Copy the secret for/ });
	expect(heading.getAttribute("aria-describedby")).toBeTruthy();
	expect(heading.hasAttribute("aria-describedby")).toBe(true);
	const warning = document.getElementById(
		heading.getAttribute("aria-describedby") ?? "",
	);
	expect(warning?.textContent).toContain("only time Portikus shows it");
});

test("focus lands on the new secret's heading after Renew with a new secret", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_aaaa");
	fireEvent.click(
		row("portikus_aaaa").getByRole("button", { name: "Renew with a new secret…" }),
	);
	const confirm = await screen.findByTestId("api-key-rotate-confirm");
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Renew with a new secret" }),
	);
	const secret = await screen.findByTestId("api-key-secret");
	const heading = within(secret).getByRole("heading", { name: /Copy the secret for/ });
	await waitFor(() => expect(document.activeElement).toBe(heading));
});

test("the pane is one named region; the list and create parts are not regions", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
	await screen.findByTestId("api-key-portikus_aaaa");
	const pane = screen.getByRole("region", { name: "API keys" });
	expect(within(pane).queryAllByRole("region")).toHaveLength(0);
	expect(within(pane).getByRole("heading", { name: "Your API keys" })).toBeDefined();
	expect(
		within(pane).getByRole("heading", { name: "Create an API key" }),
	).toBeDefined();
});

test("Enter in the renew code field submits it", async () => {
	renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
	const confirm = await openRotate();
	const code = within(confirm).getByLabelText("Two-step sign-in code");
	fireEvent.change(code, { target: { value: "123456" } });
	fireEvent.keyDown(code, { key: "Enter" });
	await screen.findByTestId("api-key-secret");
	expect(rotateCalls().at(-1)?.body).toEqual({ code: "123456" });
});

describe("a proof from the last 30 minutes (SPEC.md section 5.3)", () => {
	test("skips the create form's own proof", async () => {
		stepUpWindow = new Date(Date.now() + 600_000).toISOString();
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
		await waitFor(() =>
			expect(calls.some((call) => call.url === "/me/step-up")).toBe(true),
		);
		await openCreate();
		await waitFor(() =>
			expect(screen.queryByTestId("api-key-second-factor")).toBeNull(),
		);
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "CI" } });
		fireEvent.click(screen.getByTestId("api-key-create-submit"));
		await screen.findByTestId("api-key-secret");
		expect(calls.filter((call) => call.method === "POST").at(-1)?.body).toEqual({
			name: "CI",
			scope: "read",
			periodDays: 30,
		});
	});

	test("skips the renew-with-a-new-secret proof", async () => {
		stepUpWindow = new Date(Date.now() + 600_000).toISOString();
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
		await screen.findByTestId("api-key-portikus_aaaa");
		await waitFor(() =>
			expect(calls.some((call) => call.url === "/me/step-up")).toBe(true),
		);
		fireEvent.click(
			row("portikus_aaaa").getByRole("button", { name: "Renew with a new secret…" }),
		);
		const confirm = await screen.findByTestId("api-key-rotate-confirm");
		await waitFor(() =>
			expect(within(confirm).queryByTestId("api-key-second-factor")).toBeNull(),
		);
		fireEvent.click(
			within(confirm).getByRole("button", { name: "Renew with a new secret" }),
		);
		await screen.findByTestId("api-key-secret");
		expect(
			calls.find((call) => call.url === `/me/api-keys/${ACTIVE.id}/rotate`)?.body,
		).toEqual({});
	});

	test("a lapsed window keeps the in-form proof", async () => {
		stepUpWindow = new Date(Date.now() - 1000).toISOString();
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor />);
		await waitFor(() =>
			expect(calls.some((call) => call.url === "/me/step-up")).toBe(true),
		);
		await openCreate();
		expect(screen.getByTestId("api-key-second-factor")).toBeTruthy();
	});
});

const GRANT = {
	id: 41,
	keyId: ACTIVE.id,
	kind: "role_grant",
	role: "administrator",
	userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	invitationId: null,
	displayName: "Ada Lovelace",
	email: "ada@example.edu",
	at: "2026-11-20T10:00:00.000Z",
};
const INVITE = {
	...GRANT,
	id: 42,
	kind: "invitation",
	role: "instructor",
	userId: null,
	invitationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	displayName: "Grace Hopper",
	email: "grace@example.edu",
};

async function openRevoke(canUndo = true) {
	renderWithQuery(
		<ApiKeysPane highlightId={null} needsSecondFactor={false} canUndo={canUndo} />,
	);
	await screen.findByTestId("api-key-portikus_aaaa");
	fireEvent.click(row("portikus_aaaa").getByRole("button", { name: "Revoke…" }));
	return await screen.findByTestId("api-key-revoke-confirm");
}

describe("undoing what a key changed (SPEC.md section 20.4)", () => {
	test("each change still in effect is listed with a ticked box, and Revoke sends them all", async () => {
		staffChanges = [GRANT, INVITE];
		const confirm = await openRevoke();
		const group = await within(confirm).findByRole("group", {
			name: /Staff changes made with this key/,
		});
		const boxes = within(group).getAllByRole("checkbox") as HTMLInputElement[];
		expect(boxes.map((box) => box.checked)).toEqual([true, true]);
		expect(
			within(group).getByRole("checkbox", {
				name: "Made Ada Lovelace an administrator",
			}),
		).toBeDefined();
		expect(
			within(group).getByRole("checkbox", {
				name: "Invited Grace Hopper as an instructor",
			}),
		).toBeDefined();
		// The email sits in the box's description, not its name.
		expect(
			within(group)
				.getByRole("checkbox", { name: "Made Ada Lovelace an administrator" })
				.getAttribute("aria-describedby"),
		).toBeTruthy();
		expect(group.textContent).toContain("ada@example.edu");
		fireEvent.click(
			within(confirm).getByRole("button", { name: "Revoke key and undo 2 changes" }),
		);
		await waitFor(() =>
			expect(calls.find((call) => call.url.endsWith("/revoke"))?.body).toEqual({
				undo: [41, 42],
			}),
		);
	});

	test("unticking a change sends fewer, and the button says how many", async () => {
		staffChanges = [GRANT, INVITE];
		const confirm = await openRevoke();
		fireEvent.click(
			await within(confirm).findByRole("checkbox", {
				name: "Invited Grace Hopper as an instructor",
			}),
		);
		fireEvent.click(
			within(confirm).getByRole("button", { name: "Revoke key and undo 1 change" }),
		);
		await waitFor(() =>
			expect(calls.find((call) => call.url.endsWith("/revoke"))?.body).toEqual({
				undo: [41],
			}),
		);
	});

	test("unticking everything revokes the key and undoes nothing", async () => {
		staffChanges = [GRANT];
		const confirm = await openRevoke();
		fireEvent.click(
			await within(confirm).findByRole("checkbox", { name: /Made Ada Lovelace/ }),
		);
		fireEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
		await waitFor(() =>
			expect(calls.find((call) => call.url.endsWith("/revoke"))?.body).toEqual({
				undo: [],
			}),
		);
	});

	test("with nothing to undo the dialog says nothing extra", async () => {
		const confirm = await openRevoke();
		await waitFor(() =>
			expect(
				within(confirm)
					.getByRole("button", { name: "Revoke key" })
					.getAttribute("aria-disabled"),
			).toBeNull(),
		);
		expect(within(confirm).queryByRole("group")).toBeNull();
		expect(within(confirm).queryByRole("checkbox")).toBeNull();
		expect(confirm.textContent).not.toContain("Checking");
	});

	test("the status line that carries the outcome is an explicit polite live region", async () => {
		await openRevoke();
		const line = screen.getByTestId("api-keys-status").parentElement;
		expect(line?.getAttribute("role")).toBe("status");
		expect(line?.getAttribute("aria-live")).toBe("polite");
	});

	test("Revoke waits for the list, so an undo is never skipped by a fast click", async () => {
		staffChanges = [GRANT];
		const confirm = await openRevoke();
		const button = within(confirm).getByRole("button", { name: "Revoke key" });
		expect(button.getAttribute("aria-disabled")).toBe("true");
		expect(confirm.textContent).toContain("Checking what this key changed");
		// The loading sentence is read out once.
		const said = () =>
			within(confirm)
				.getAllByRole("status")
				.map((region) => region.textContent)
				.join("|");
		expect(said()).not.toContain("Checking what the key changed");
		// The dialog's reason line says it; the list's own status region does not say it again.
		expect(said().match(/Checking what/g)).toHaveLength(1);
		await within(confirm).findByRole("checkbox");
		expect(said()).toContain("1 staff change can be undone.");
	});

	test("what was undone is announced, and what was not is listed with the reason", async () => {
		staffChanges = [GRANT, INVITE];
		revokeAnswer = {
			affected: 1,
			undone: [42],
			notUndone: [{ id: 41, message: "Ada Lovelace is the last administrator." }],
		};
		const confirm = await openRevoke();
		await within(confirm).findByRole("checkbox", { name: /Made Ada Lovelace/ });
		fireEvent.click(
			within(confirm).getByRole("button", { name: "Revoke key and undo 2 changes" }),
		);
		await waitFor(() =>
			expect(screen.getByTestId("api-keys-status").textContent).toBe(
				"Claude on my laptop revoked. Undid 1 change.",
			),
		);
		const problem = screen.getByTestId("api-keys-not-undone");
		const region = screen.getByTestId("api-keys-not-undone-region");
		expect(region.getAttribute("role")).toBe("alert");
		expect(region.getAttribute("aria-live")).toBe("assertive");
		expect(region.contains(problem)).toBe(true);
		expect(problem.textContent).toContain("1 change could not be undone.");
		expect(problem.textContent).toContain("Made Ada Lovelace an administrator.");
		expect(problem.textContent).toContain("Ada Lovelace is the last administrator.");
	});

	test("a failed list does not stop the revoke: it says so and sends nothing to undo", async () => {
		staffFails = true;
		const confirm = await openRevoke();
		const alert = await within(confirm).findByText(/Could not check/);
		expect(alert.getAttribute("role")).toBe("alert");
		fireEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
		await waitFor(() =>
			expect(calls.find((call) => call.url.endsWith("/revoke"))?.body).toEqual({
				undo: [],
			}),
		);
	});

	test("an owner who is not an administrator is never offered the list", async () => {
		staffChanges = [GRANT];
		const confirm = await openRevoke(false);
		expect(within(confirm).queryByRole("checkbox")).toBeNull();
		expect(calls.some((call) => call.url.endsWith("/staff-changes"))).toBe(false);
	});

	test("reopening the dialog asks again and starts with every box ticked", async () => {
		staffChanges = [GRANT];
		const confirm = await openRevoke();
		fireEvent.click(await within(confirm).findByRole("checkbox"));
		fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(screen.queryByTestId("api-key-revoke-confirm")).toBeNull(),
		);
		fireEvent.click(row("portikus_aaaa").getByRole("button", { name: "Revoke…" }));
		const again = await screen.findByTestId("api-key-revoke-confirm");
		const box = (await within(again).findByRole("checkbox")) as HTMLInputElement;
		expect(box.checked).toBe(true);
		expect(calls.filter((call) => call.url.endsWith("/staff-changes"))).toHaveLength(2);
	});
});

describe("the create form's period choices follow the access (SPEC.md section 20.4)", () => {
	beforeEach(() => {
		periods = [7, 30, 90, null];
	});

	function offered(): (string | null | undefined)[] {
		const group = screen.getByRole("group", { name: "Expires after" });
		return within(group)
			.getAllByRole("radio")
			.map((radio) => (radio as HTMLInputElement).labels?.[0]?.textContent);
	}

	test("read and write keep every choice", async () => {
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
		await openCreate();
		expect(offered()).toEqual(["7 days", "30 days", "90 days", "Never"]);
		fireEvent.click(screen.getByRole("radio", { name: /^Write/ }));
		expect(offered()).toEqual(["7 days", "30 days", "90 days", "Never"]);
	});

	test("a destructive key offers only 7 and 30 days", async () => {
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
		await openCreate();
		fireEvent.click(screen.getByRole("radio", { name: /^Destructive/ }));
		expect(offered()).toEqual(["7 days", "30 days"]);
		expect(screen.getByText(/lasts 30 days at most/)).toBeDefined();
	});

	test("choosing destructive with Never selected moves the choice to 30 days", async () => {
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
		await openCreate();
		fireEvent.click(screen.getByRole("radio", { name: "Never" }));
		fireEvent.click(screen.getByRole("radio", { name: /^Destructive/ }));
		expect(
			(screen.getByRole("radio", { name: "30 days" }) as HTMLInputElement).checked,
		).toBe(true);
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ops" } });
		fireEvent.click(screen.getByTestId("api-key-create-submit"));
		await waitFor(() =>
			expect(
				calls.find((call) => call.url === "/me/api-keys" && call.method === "POST")
					?.body,
			).toEqual({ name: "Ops", scope: "destructive", periodDays: 30 }),
		);
	});

	test("a 7-day choice survives the switch to destructive", async () => {
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
		await openCreate();
		fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
		fireEvent.click(screen.getByRole("radio", { name: /^Destructive/ }));
		expect(
			(screen.getByRole("radio", { name: "7 days" }) as HTMLInputElement).checked,
		).toBe(true);
	});

	test("an account with one period is told it for a destructive key too", async () => {
		periods = [30];
		renderWithQuery(<ApiKeysPane highlightId={null} needsSecondFactor={false} />);
		await openCreate();
		fireEvent.click(screen.getByRole("radio", { name: /^Destructive/ }));
		expect(screen.getByTestId("api-key-period-fixed").textContent).toContain("30 days");
	});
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

describe("secrets leave the mutation cache (SPEC.md section 24.1)", () => {
	test("a new key's secret is on screen but not in the cache, and stays out after Done", async () => {
		const client = renderWithQuery(
			<ApiKeysPane highlightId={null} needsSecondFactor={false} />,
		);
		await openCreate();
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Codex" } });
		fireEvent.click(screen.getByTestId("api-key-create-submit"));
		await screen.findByTestId("api-key-secret");
		await waitFor(() => expect(heldByMutations(client)).not.toContain(SECRET));
		fireEvent.click(screen.getByTestId("api-key-secret-done"));
		await waitFor(() => expect(heldByMutations(client)).not.toContain(SECRET));
	});

	test("a rejected code leaves the cache once the form shows the error", async () => {
		const client = renderWithQuery(
			<ApiKeysPane highlightId={null} needsSecondFactor />,
		);
		await openCreate();
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "CI" } });
		fireEvent.change(screen.getByLabelText("Two-step sign-in code"), {
			target: { value: "000000" },
		});
		fireEvent.click(screen.getByTestId("api-key-create-submit"));
		expect(await screen.findByText("That code is not right.")).toBeTruthy();
		await waitFor(() => expect(heldByMutations(client)).not.toContain("000000"));
	});

	test("a passkey-made key's secret is not left in the cache", async () => {
		const client = renderWithQuery(
			<ApiKeysPane highlightId={null} needsSecondFactor />,
		);
		await openCreate();
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Laptop" } });
		fireEvent.click(await screen.findByTestId("api-key-passkey"));
		await screen.findByTestId("api-key-secret");
		await waitFor(() => expect(heldByMutations(client)).not.toContain(SECRET));
	});

	test("a rotated key's new secret and the code sent with it are not left in the cache", async () => {
		const client = renderWithQuery(
			<ApiKeysPane highlightId={null} needsSecondFactor />,
		);
		await screen.findByTestId("api-key-portikus_aaaa");
		fireEvent.click(
			row("portikus_aaaa").getByRole("button", { name: "Renew with a new secret…" }),
		);
		const confirm = await screen.findByTestId("api-key-rotate-confirm");
		fireEvent.change(within(confirm).getByLabelText("Two-step sign-in code"), {
			target: { value: "123456" },
		});
		fireEvent.click(
			within(confirm).getByRole("button", { name: "Renew with a new secret" }),
		);
		await screen.findByTestId("api-key-secret");
		await waitFor(() => {
			const held = heldByMutations(client);
			expect(held).not.toContain("portikus_dddd_new");
			expect(held).not.toContain("123456");
		});
	});

	test("leaving the page while the secret is shown drops it from the cache", async () => {
		const client = renderWithQuery(
			<ApiKeysPane highlightId={null} needsSecondFactor={false} />,
		);
		await openCreate();
		fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Codex" } });
		fireEvent.click(screen.getByTestId("api-key-create-submit"));
		await screen.findByTestId("api-key-secret");
		cleanup();
		await waitFor(() => expect(heldByMutations(client)).not.toContain(SECRET));
	});
});
