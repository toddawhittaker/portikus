import type { Workspace } from "@portikus/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createLayoutStore, LayoutStoreContext } from "../layout/store.js";
import { takeTerminalInput } from "../terminal/pendingInput.js";
import { json, project, renderWithQuery, stubFetch, WORKSPACE } from "../test-utils.js";
import { StatusBar } from "./StatusBar.js";
import type { WorkspaceDialogMode } from "./WorkspaceDialog.js";

/**
 * The "Your workspace" dialog's list of packages to reinstall, which stays
 * after the notice is dismissed, and its Run now (SPEC.md §22.3, §25.8).
 */

afterEach(() => vi.unstubAllGlobals());

const PROJECT = project();
const NEW_TERMINAL = {
	id: "33333333-3333-4333-8333-333333333333",
	workspaceId: WORKSPACE.id,
	name: "Reinstall packages",
	cwd: PROJECT.path,
	position: 0,
	projectId: PROJECT.id,
	createdAt: "2026-01-01T00:00:00.000Z",
	endedAt: null,
	theme: "dark",
	kind: "terminal",
};

function Bar({ workspace }: { workspace: Workspace }) {
	const [dialog, setDialog] = useState<WorkspaceDialogMode>("open");
	return (
		<StatusBar
			workspaceId={workspace.id}
			project={PROJECT}
			workspace={workspace}
			dialog={dialog}
			onDialogChange={setDialog}
		/>
	);
}

function render(note: object, workspace: Workspace = WORKSPACE) {
	const store = createLayoutStore(PROJECT.id);
	const posts: unknown[] = [];
	const fetch = stubFetch((url, init) => {
		if (url === `/workspaces/${WORKSPACE.id}/reinstall-note`) return json(200, note);
		if (url === `/workspaces/${WORKSPACE.id}/terminals` && init?.method === "POST") {
			posts.push(JSON.parse(String(init.body)));
			return json(201, NEW_TERMINAL);
		}
		return json(404, { error: { code: "NOT_FOUND", message: "no" } });
	});
	renderWithQuery(
		<LayoutStoreContext.Provider value={store}>
			<Bar workspace={workspace} />
		</LayoutStoreContext.Provider>,
	);
	return { store, posts, fetch };
}

test("after a dismissal the dialog still lists what dpkg lacks, with the command", async () => {
	render({ packages: [], missing: ["python3-venv", "htop"] });

	const list = await screen.findByTestId("reinstall-list");
	expect(
		within(list).getByRole("heading", { level: 4, name: "Packages to reinstall" }),
	).toBeTruthy();
	const names = within(list).getByRole("list");
	// list-none drops the list role in Safari with VoiceOver, so it is stated.
	expect(names.getAttribute("role")).toBe("list");
	const items = within(names).getAllByRole("listitem");
	expect(items.map((item) => item.textContent)).toEqual(["python3-venv", "htop"]);
	expect(screen.getByTestId("reinstall-dialog-command").textContent).toBe(
		"sudo apt install python3-venv htop",
	);
	expect(within(list).getByRole("button", { name: "Copy command" })).toBeTruthy();
	expect(within(list).getByRole("button", { name: "Run now" })).toBeTruthy();
	// It sits in the Rebuilds section, under its note.
	const rebuilds = screen.getByRole("region", { name: "Rebuilds" });
	expect(rebuilds.contains(list)).toBe(true);
});

test("with nothing missing the Rebuilds section has only its note", async () => {
	const { fetch } = render({ packages: [], missing: [] });
	await screen.findByTestId("rebuild-note");
	await waitFor(() =>
		expect(fetch).toHaveBeenCalledWith(
			`/workspaces/${WORKSPACE.id}/reinstall-note`,
			expect.anything(),
		),
	);
	expect(screen.queryByTestId("reinstall-list")).toBeNull();
	expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
});

test("a stopped workspace shows no list and asks nothing", async () => {
	render(
		{ packages: [], missing: ["htop"] },
		{ ...WORKSPACE, state: "stopped", desiredState: "stopped" },
	);
	await screen.findByTestId("rebuild-note");
	expect(screen.queryByTestId("reinstall-list")).toBeNull();
});

test("Run now closes the dialog, opens a terminal and queues the -y line", async () => {
	const { store, posts } = render({ packages: [], missing: ["python3-venv", "g++"] });
	fireEvent.click(await screen.findByRole("button", { name: "Run now" }));

	await waitFor(() => expect(store.getState().focusedPaneId).toBe(NEW_TERMINAL.id));
	expect(screen.queryByTestId("dialog-workspace-status")).toBeNull();
	expect(posts).toEqual([{ projectId: PROJECT.id, name: "Reinstall packages" }]);
	expect(takeTerminalInput(NEW_TERMINAL.id)).toBe(
		"sudo apt install -y python3-venv g++\r",
	);
});
