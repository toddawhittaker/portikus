import type { AgentKeyList } from "@portikus/contracts";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery, stubFetch } from "../../test-utils.js";
import { AgentKeysGroup, CAP_TEXT, REVOKE_TEXT } from "./AgentKeysGroup.js";

/** The coding agent keys group on the AI tab (SPEC.md sections 10.6 and 25.8). */

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const ALICE = "6f1c1e1e-0000-4000-8000-000000000001";

const ONE: AgentKeyList = {
	keys: [
		{
			userId: ALICE,
			name: "Alice Student",
			email: "alice@example.edu",
			provider: "anthropic",
			keyHint: "WXYZ",
			issuedAt: "2026-12-01T10:00:00.000Z",
		},
	],
};

function serve(list: AgentKeyList) {
	let current = list;
	const sent: { url: string; method: string }[] = [];
	stubFetch((url, init) => {
		const method = init?.method ?? "GET";
		sent.push({ url, method });
		if (method === "DELETE") {
			current = { keys: [] };
			return json(204, null);
		}
		return json(200, current);
	});
	return sent;
}

test("the caps and what a revoke does are said on the page", async () => {
	serve({ keys: [] });
	renderWithQuery(<AgentKeysGroup />);
	expect((await screen.findByTestId("agent-keys-caps")).textContent).toBe(CAP_TEXT);
	expect(CAP_TEXT).toContain("never the default workspace");
	expect(CAP_TEXT).toContain("8 December 2026");
	expect((await screen.findByTestId("agent-keys-empty")).textContent).toMatch(
		/institution-paid coding agents are off/,
	);
	expect(document.body.textContent).toContain(REVOKE_TEXT);
});

test("the list shows each student's provider and the key's last four characters", async () => {
	serve(ONE);
	renderWithQuery(<AgentKeysGroup />);
	const row = await screen.findByTestId(`agent-key-${ALICE}-anthropic`);
	expect(row.textContent).toContain("Alice Student");
	expect(row.textContent).toContain("alice@example.edu");
	expect(row.textContent).toContain("Anthropic (Claude Code)");
	expect(row.textContent).toContain("…WXYZ");
});

test("Revoke asks first and Cancel sends nothing", async () => {
	const sent = serve(ONE);
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(
		await screen.findByRole("button", { name: /Revoke Alice Student's/ }),
	);
	const dialog = await screen.findByTestId("dialog-revoke-agent-key");
	expect(dialog.textContent).toContain(REVOKE_TEXT);
	fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
	await waitFor(() =>
		expect(screen.queryByTestId("dialog-revoke-agent-key")).toBeNull(),
	);
	expect(sent.some((call) => call.method === "DELETE")).toBe(false);
});

test("a confirmed revoke deletes the key and the list empties", async () => {
	const sent = serve(ONE);
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(
		await screen.findByRole("button", { name: /Revoke Alice Student's/ }),
	);
	const dialog = await screen.findByTestId("dialog-revoke-agent-key");
	fireEvent.click(within(dialog).getByRole("button", { name: "Revoke key" }));
	await screen.findByTestId("agent-keys-empty");
	expect(sent).toContainEqual({
		url: `/admin/agent-keys/${ALICE}/anthropic`,
		method: "DELETE",
	});
});

test("Upload with nothing chosen names each missing field and sends nothing", async () => {
	const sent = serve({ keys: [] });
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(await screen.findByTestId("agent-keys-upload"));
	expect(await screen.findByText("Choose a provider.")).toBeTruthy();
	expect(screen.getByText("Choose a CSV file.")).toBeTruthy();
	expect(sent.some((call) => call.method === "POST")).toBe(false);
});

test("after an upload the result stays on the page and the file's text leaves the query cache", async () => {
	const text = `login,key\r\nalice@example.edu,sk-ant-test-${"9".repeat(24)}\r\n`;
	stubFetch((url, init) => {
		if (url === "/admin/agent-keys/upload" && init?.method === "POST") {
			return json(200, {
				rows: [
					{
						line: 2,
						login: "alice@example.edu",
						outcome: "issued",
						keyHint: "9999",
						reason: null,
					},
				],
			});
		}
		return json(200, { keys: [] });
	});
	const client = renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(await screen.findByLabelText("Provider"));
	fireEvent.click(
		await screen.findByRole("option", { name: "Anthropic (Claude Code)" }),
	);
	fireEvent.change(screen.getByTestId("agent-keys-file"), {
		target: { files: [new File([text], "keys.csv", { type: "text/csv" })] },
	});
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	expect((await screen.findByTestId("agent-keys-result")).textContent).toBe(
		"1 key stored, 0 rows refused.",
	);
	expect(screen.getByTestId("agent-keys-row-2").textContent).toContain("9999");
	await waitFor(() => {
		const held = client
			.getMutationCache()
			.getAll()
			.map((mutation) => JSON.stringify(mutation.state.variables ?? null));
		expect(held.join("")).not.toContain("sk-ant-test-");
	});
});

const BOB = "6f1c1e1e-0000-4000-8000-000000000002";

const TWO: AgentKeyList = {
	keys: [
		ONE.keys[0] as AgentKeyList["keys"][number],
		{
			userId: BOB,
			name: "Bob Student",
			email: "bob@example.edu",
			provider: "openai",
			keyHint: "ABCD",
			issuedAt: "2026-12-02T10:00:00.000Z",
		},
	],
};

/** Serves the list and drops a key from it when its DELETE comes. */
function serveRemovable(list: AgentKeyList) {
	let current = list.keys;
	stubFetch((url, init) => {
		if ((init?.method ?? "GET") === "DELETE") {
			current = current.filter((key) => !url.includes(`/${key.userId}/`));
			return json(204, null);
		}
		return json(200, { keys: current });
	});
}

async function revokeKey(name: RegExp) {
	fireEvent.click(await screen.findByRole("button", { name }));
	const dialog = await screen.findByTestId("dialog-revoke-agent-key");
	fireEvent.click(within(dialog).getByRole("button", { name: "Revoke key" }));
}

test("after a revoke focus moves to the next row's Revoke button, never the page body", async () => {
	serveRemovable(TWO);
	renderWithQuery(<AgentKeysGroup />);
	await revokeKey(/Revoke Alice Student's/);
	await waitFor(() =>
		expect(screen.queryByTestId(`agent-key-${ALICE}-anthropic`)).toBeNull(),
	);
	const next = screen.getByRole("button", { name: /Revoke Bob Student's/ });
	await waitFor(() => expect(document.activeElement).toBe(next));
});

test("after the last key is revoked focus moves to the Stored keys heading", async () => {
	serveRemovable(ONE);
	renderWithQuery(<AgentKeysGroup />);
	await revokeKey(/Revoke Alice Student's/);
	await screen.findByTestId("agent-keys-empty");
	const heading = screen.getByRole("heading", { name: "Stored keys" });
	expect(heading.getAttribute("tabindex")).toBe("-1");
	await waitFor(() => expect(document.activeElement).toBe(heading));
});

test("Cancel cannot close the revoke confirm while the delete is pending, and says why", async () => {
	stubFetch((_url, init) =>
		(init?.method ?? "GET") === "DELETE"
			? new Promise<Response>(() => {})
			: json(200, ONE),
	);
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(
		await screen.findByRole("button", { name: /Revoke Alice Student's/ }),
	);
	const dialog = await screen.findByTestId("dialog-revoke-agent-key");
	fireEvent.click(within(dialog).getByRole("button", { name: "Revoke key" }));
	const cancel = await within(dialog).findByRole("button", { name: "Cancel" });
	await waitFor(() => expect(cancel.getAttribute("aria-disabled")).toBe("true"));
	expect(within(dialog).getByTestId("dialog-cancel-disabled-reason").textContent).toBe(
		"Working…",
	);
	fireEvent.click(cancel);
	expect(screen.queryByTestId("dialog-revoke-agent-key")).not.toBeNull();
});

test("an upload with no provider focuses the provider; with no file, the file field", async () => {
	serve({ keys: [] });
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(await screen.findByTestId("agent-keys-upload"));
	await screen.findByText("Choose a provider.");
	expect(document.activeElement).toBe(
		screen.getByRole("combobox", { name: "Provider" }),
	);
	fireEvent.click(await screen.findByLabelText("Provider"));
	fireEvent.click(
		await screen.findByRole("option", { name: "Anthropic (Claude Code)" }),
	);
	// The list hands focus back to its trigger as it closes; the upload comes after.
	await waitFor(() =>
		expect(document.activeElement).toBe(
			screen.getByRole("combobox", { name: "Provider" }),
		),
	);
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	await screen.findByText("Choose a CSV file.");
	expect(document.activeElement).toBe(screen.getByTestId("agent-keys-file"));
});

test("a failed upload is an alert and the previous upload's rows are gone", async () => {
	let posts = 0;
	stubFetch((url, init) => {
		if (url === "/admin/agent-keys/upload" && init?.method === "POST") {
			posts += 1;
			return posts === 1
				? json(200, {
						rows: [
							{
								line: 2,
								login: "alice@example.edu",
								outcome: "issued",
								keyHint: "9999",
								reason: null,
							},
						],
					})
				: json(400, { code: "BAD_REQUEST", message: "The header must be login,key" });
		}
		return json(200, { keys: [] });
	});
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(await screen.findByLabelText("Provider"));
	fireEvent.click(
		await screen.findByRole("option", { name: "Anthropic (Claude Code)" }),
	);
	const choose = () =>
		fireEvent.change(screen.getByTestId("agent-keys-file"), {
			target: {
				files: [new File(["login,key\r\n"], "keys.csv", { type: "text/csv" })],
			},
		});
	choose();
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	await screen.findByTestId("agent-keys-row-2");
	choose();
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	const problem = await screen.findByTestId("agent-keys-problem");
	expect(problem.getAttribute("role")).toBe("alert");
	expect(screen.queryByTestId("agent-keys-row-2")).toBeNull();
	expect(screen.queryByTestId("agent-keys-result")).toBeNull();
});

test("a double click on Upload sends the file once", async () => {
	let posts = 0;
	stubFetch((url, init) => {
		if (url === "/admin/agent-keys/upload" && init?.method === "POST") {
			posts += 1;
			return json(200, {
				rows: [
					{
						line: 2,
						login: "alice@example.edu",
						outcome: "issued",
						keyHint: "9999",
						reason: null,
					},
				],
			});
		}
		return json(200, { keys: [] });
	});
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(await screen.findByLabelText("Provider"));
	fireEvent.click(
		await screen.findByRole("option", { name: "Anthropic (Claude Code)" }),
	);
	fireEvent.change(screen.getByTestId("agent-keys-file"), {
		target: { files: [new File(["login,key\r\n"], "keys.csv", { type: "text/csv" })] },
	});

	// Both clicks come before the file has been read.
	const upload = screen.getByTestId("agent-keys-upload");
	fireEvent.click(upload);
	fireEvent.click(upload);

	await screen.findByTestId("agent-keys-result");
	expect(posts).toBe(1);

	// A later upload is not held back by the first.
	fireEvent.change(screen.getByTestId("agent-keys-file"), {
		target: { files: [new File(["login,key\r\n"], "more.csv", { type: "text/csv" })] },
	});
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	await waitFor(() => expect(posts).toBe(2));
});

test("a file that cannot be read is an alert, and a second try is not held back", async () => {
	let posts = 0;
	stubFetch((url, init) => {
		if (url === "/admin/agent-keys/upload" && init?.method === "POST") {
			posts += 1;
			return json(200, { rows: [] });
		}
		return json(200, { keys: [] });
	});
	renderWithQuery(<AgentKeysGroup />);
	fireEvent.click(await screen.findByLabelText("Provider"));
	fireEvent.click(
		await screen.findByRole("option", { name: "Anthropic (Claude Code)" }),
	);
	const gone = new File(["login,key\r\n"], "keys.csv", { type: "text/csv" });
	gone.text = () => Promise.reject(new Error("The file could not be read."));
	fireEvent.change(screen.getByTestId("agent-keys-file"), {
		target: { files: [gone] },
	});
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	expect((await screen.findByTestId("agent-keys-problem")).getAttribute("role")).toBe(
		"alert",
	);
	expect(posts).toBe(0);

	fireEvent.change(screen.getByTestId("agent-keys-file"), {
		target: { files: [new File(["login,key\r\n"], "ok.csv", { type: "text/csv" })] },
	});
	fireEvent.click(screen.getByTestId("agent-keys-upload"));
	await waitFor(() => expect(posts).toBe(1));
});
