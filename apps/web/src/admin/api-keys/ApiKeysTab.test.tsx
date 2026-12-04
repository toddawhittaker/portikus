/** The admin API keys tab (SPEC.md sections 24.8 and 24.13). */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { ApiKeysTab, keyOwners } from "./ApiKeysTab.js";

const ADA = "11111111-1111-4111-8111-111111111111";
const BEN = "22222222-2222-4222-8222-222222222222";

function key(n: number, state: string, owner: string) {
	return {
		id: `3333333${n}-3333-4333-8333-333333333333`,
		name: `Key ${n}`,
		prefix: `portikus_k${n}`,
		scope: "write",
		periodDays: 30,
		state,
		createdAt: "2026-11-01T10:00:00.000Z",
		expiresAt: "2026-12-01T10:00:00.000Z",
		lastUsedAt: null,
		revokedAt: state === "revoked" ? "2026-11-10T10:00:00.000Z" : null,
		owner: {
			id: owner,
			displayName: owner === ADA ? "Ada Admin" : "Ben Instructor",
			role: owner === ADA ? "administrator" : "instructor",
		},
	};
}

const KEYS = [
	key(1, "active", ADA),
	key(2, "expired", ADA),
	key(3, "revoked", ADA),
	key(4, "active", BEN),
];

let posts: string[];
let bodies: unknown[];
let lists: string[];
let staffChanges: object[];
let answer: object;
let staffFails: boolean;

beforeEach(() => {
	posts = [];
	bodies = [];
	lists = [];
	staffChanges = [];
	answer = { affected: 2 };
	staffFails = false;
	stubFetch((url, init) => {
		if (init?.method === "POST") {
			posts.push(url);
			bodies.push(JSON.parse(String(init.body)));
			return json(200, answer);
		}
		if (url.startsWith("/admin/api-keys/staff-changes")) {
			lists.push(url);
			return staffFails
				? json(500, { code: "INTERNAL", message: "Could not check." })
				: json(200, { changes: staffChanges });
		}
		if (url === "/admin/api-keys") return json(200, { keys: KEYS });
		throw new Error(`unexpected request to ${url}`);
	});
});

afterEach(() => vi.unstubAllGlobals());

/** Wait until the confirm has its list and the button is live. */
async function ready(confirm: HTMLElement, name: string) {
	await waitFor(() =>
		expect(
			within(confirm).getByRole("button", { name }).getAttribute("aria-disabled"),
		).toBeNull(),
	);
}

test("the owners are listed once each, by name", () => {
	expect(keyOwners(KEYS as never)).toEqual([
		{ value: ADA, label: "Ada Admin" },
		{ value: BEN, label: "Ben Instructor" },
	]);
});

test("every key on the site shows with its owner, and a revoked key has no actions", async () => {
	renderWithQuery(<ApiKeysTab />);
	const table = await screen.findByTestId("api-keys-table");
	expect(within(table).getAllByRole("row")).toHaveLength(5);
	const first = within(screen.getByTestId("admin-api-key-portikus_k1"));
	expect(first.getByText("Ada Admin")).toBeDefined();
	expect(first.getByText("Write")).toBeDefined();
	expect(first.getByRole("button", { name: "Expire…" })).toBeDefined();
	// Expired keys can only be revoked; revoked keys keep nothing.
	const expired = within(screen.getByTestId("admin-api-key-portikus_k2"));
	expect(expired.queryByRole("button", { name: "Expire…" })).toBeNull();
	expect(expired.getByRole("button", { name: "Revoke…" })).toBeDefined();
	expect(
		within(screen.getByTestId("admin-api-key-portikus_k3")).queryAllByRole("button"),
	).toHaveLength(0);
});

test("expire one key confirms with its count and posts to that key", async () => {
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	fireEvent.click(
		within(screen.getByTestId("admin-api-key-portikus_k1")).getByRole("button", {
			name: "Expire…",
		}),
	);
	const confirm = await screen.findByTestId("api-keys-confirm");
	expect(confirm.textContent).toContain("This affects 1 key");
	expect(confirm.textContent).toContain("can be renewed by its owner");
	await ready(confirm, "Expire key");
	fireEvent.click(within(confirm).getByRole("button", { name: "Expire key" }));
	await waitFor(() =>
		expect(posts).toEqual([`/admin/api-keys/${key(1, "active", ADA).id}/expire`]),
	);
});

test("revoke every key counts active and expired keys and says revoked ones never renew", async () => {
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	fireEvent.click(screen.getByTestId("api-keys-revoke-all"));
	const confirm = await screen.findByTestId("api-keys-confirm");
	expect(confirm.textContent).toContain("Revoke every API key on the site?");
	expect(confirm.textContent).toContain("This affects 3 keys");
	expect(confirm.textContent).toContain("can never be renewed");
	await ready(confirm, "Revoke 3 keys");
	fireEvent.click(within(confirm).getByRole("button", { name: "Revoke 3 keys" }));
	await waitFor(() => expect(posts).toEqual(["/admin/api-keys/revoke-all"]));
});

test("an empty site says where keys come from", async () => {
	stubFetch(() => json(200, { keys: [] }));
	renderWithQuery(<ApiKeysTab />);
	expect((await screen.findByText("No API keys yet")).textContent).toBe(
		"No API keys yet",
	);
	expect(screen.queryByTestId("api-keys-table")).toBeNull();
});

test("each row's Expire and Revoke buttons are described by the key's name and its owner", async () => {
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const first = within(screen.getByTestId("admin-api-key-portikus_k1"));
	for (const name of ["Expire…", "Revoke…"]) {
		const button = first.getByRole("button", { name });
		const text = (button.getAttribute("aria-describedby") ?? "")
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent)
			.join(" | ");
		expect(text).toContain("Ada Admin");
		expect(text.split(" | ")).toHaveLength(2);
	}
});

test("the tab's intro links to its administrator help topic", async () => {
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const intro = screen.getByTestId("intro-admin-api-keys");
	expect(intro.querySelector("a")?.getAttribute("href")).toBe(
		"/admin/help#admin-api-keys",
	);
});

const GRANT = {
	id: 51,
	keyId: key(1, "active", ADA).id,
	kind: "role_grant",
	role: "instructor",
	userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	invitationId: null,
	displayName: "Cy Student",
	email: "cy@example.edu",
	at: "2026-11-20T10:00:00.000Z",
};
const REENABLE = {
	...GRANT,
	id: 52,
	kind: "reenable",
	role: "administrator",
	displayName: "Dee Admin",
	email: null,
	keyId: key(4, "active", BEN).id,
};

function askRevoke(prefix: string) {
	fireEvent.click(
		within(screen.getByTestId(`admin-api-key-${prefix}`)).getByRole("button", {
			name: "Revoke…",
		}),
	);
	return screen.findByTestId("api-keys-confirm");
}

test("revoking one key lists what that key changed, ticked, and sends the ticked ones", async () => {
	staffChanges = [GRANT];
	answer = { affected: 1, undone: [51], notUndone: [] };
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const confirm = await askRevoke("portikus_k1");
	const box = (await within(confirm).findByRole("checkbox", {
		name: "Made Cy Student an instructor",
	})) as HTMLInputElement;
	expect(box.checked).toBe(true);
	expect(lists).toEqual([
		`/admin/api-keys/staff-changes?keyId=${key(1, "active", ADA).id}`,
	]);
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Revoke key and undo 1 change" }),
	);
	await waitFor(() => expect(bodies).toEqual([{ undo: [51] }]));
	await screen.findByText("1 key revoked. Undid 1 change.");
	expect(screen.queryByTestId("api-keys-not-undone")).toBeNull();
});

test("an unticked change stays in effect: it is not sent", async () => {
	staffChanges = [GRANT];
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const confirm = await askRevoke("portikus_k1");
	fireEvent.click(await within(confirm).findByRole("checkbox"));
	await ready(confirm, "Revoke key");
	fireEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
	await waitFor(() => expect(bodies).toEqual([{ undo: [] }]));
});

test("a person's or the whole site's action asks for those keys' changes and names the key", async () => {
	staffChanges = [GRANT, REENABLE];
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	fireEvent.click(screen.getByTestId("api-keys-revoke-all"));
	const confirm = await screen.findByTestId("api-keys-confirm");
	const group = await within(confirm).findByRole("group", {
		name: /Staff changes made with these keys/,
	});
	expect(lists).toEqual(["/admin/api-keys/staff-changes"]);
	expect(group.textContent).toContain("with Key 1");
	expect(group.textContent).toContain("with Key 4");
	expect(
		within(group).getByRole("checkbox", {
			name: "Turned Dee Admin's administrator account back on",
		}),
	).toBeDefined();
});

test("filtering to a person asks for that person's keys", async () => {
	staffChanges = [GRANT];
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	fireEvent.click(screen.getByRole("combobox", { name: "Person" }));
	fireEvent.click(await screen.findByRole("option", { name: "Ada Admin" }));
	fireEvent.click(
		await screen.findByRole("button", { name: "Revoke all of Ada Admin's keys…" }),
	);
	await screen.findByTestId("api-keys-confirm");
	await waitFor(() =>
		expect(lists).toEqual([`/admin/api-keys/staff-changes?userId=${ADA}`]),
	);
});

test("Expire lists the changes too", async () => {
	staffChanges = [GRANT];
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	fireEvent.click(
		within(screen.getByTestId("admin-api-key-portikus_k1")).getByRole("button", {
			name: "Expire…",
		}),
	);
	const confirm = await screen.findByTestId("api-keys-confirm");
	await within(confirm).findByRole("checkbox");
	expect(
		within(confirm).getByRole("button", { name: "Expire key and undo 1 change" }),
	).toBeDefined();
});

test("with nothing to undo the confirm says nothing extra", async () => {
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const confirm = await askRevoke("portikus_k1");
	await ready(confirm, "Revoke key");
	expect(within(confirm).queryByRole("group")).toBeNull();
	expect(confirm.textContent).not.toContain("Checking");
});

test("what could not be undone stays on the page with its reason", async () => {
	staffChanges = [GRANT];
	answer = {
		affected: 1,
		undone: [],
		notUndone: [{ id: 51, message: "Cy Student is the last administrator." }],
	};
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const confirm = await askRevoke("portikus_k1");
	await within(confirm).findByRole("checkbox");
	fireEvent.click(
		within(confirm).getByRole("button", { name: "Revoke key and undo 1 change" }),
	);
	const problem = await screen.findByTestId("api-keys-not-undone");
	expect(problem.textContent).toContain("1 change could not be undone.");
	expect(problem.textContent).toContain("Made Cy Student an instructor.");
	expect(problem.textContent).toContain("Cy Student is the last administrator.");
});

test("a failed list does not stop the action", async () => {
	staffFails = true;
	renderWithQuery(<ApiKeysTab />);
	await screen.findByTestId("api-keys-table");
	const confirm = await askRevoke("portikus_k1");
	await within(confirm).findByText(/Could not check/);
	await ready(confirm, "Revoke key");
	fireEvent.click(within(confirm).getByRole("button", { name: "Revoke key" }));
	await waitFor(() => expect(bodies).toEqual([{ undo: [] }]));
});
