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
