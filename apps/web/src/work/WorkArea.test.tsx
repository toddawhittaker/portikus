import type { CourseProfile, Terminal } from "@portikus/contracts";
import { ToastProvider } from "@portikus/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { createLayoutStore, LayoutStoreContext } from "../layout/store";
import { meSettingsBody } from "../test-profile";
import { stubFetch } from "../test-utils.js";
import { terminalTabText } from "./tabItems";
import { WorkArea } from "./WorkArea";

vi.mock("../terminal/TerminalPane", () => ({
	TerminalPane: ({
		terminal,
		focusOnMount,
		onExited,
	}: {
		terminal: Terminal;
		focusOnMount?: boolean;
		onExited?: (id: string) => void;
	}) => (
		<div
			data-testid={`terminal-pane-${terminal.id}`}
			data-focus-on-mount={focusOnMount ? "true" : "false"}
		>
			<button
				type="button"
				data-testid={`fake-shell-${terminal.id}`}
				onClick={() => onExited?.(terminal.id)}
			/>
			<textarea
				className="xterm-helper-textarea"
				data-testid={`fake-input-${terminal.id}`}
			/>
		</div>
	),
}));

const revealed = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock("../chat/revealTool", () => ({
	requestToolReveal: (terminalId: string, toolId: string) =>
		revealed.push([terminalId, toolId]),
}));
vi.mock("../chat/ChatView", () => ({
	ChatView: ({ terminalId }: { terminalId: string }) => (
		<div data-testid={`chat-view-${terminalId}`} />
	),
}));

const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const ONE = "44444444-4444-4444-8444-444444444444";
const TWO = "55555555-5555-4555-8555-555555555555";

function terminal(
	id: string,
	name: string,
	endedAt: string | null = null,
	kind: Terminal["kind"] = "terminal",
): Terminal {
	return {
		id,
		workspaceId: WORKSPACE,
		name,
		cwd: "/home/student/projects/todo-api",
		position: 0,
		projectId: PROJECT,
		createdAt: "2026-01-01T00:00:00.000Z",
		theme: "dark",
		kind,
		endedAt,
	};
}

const savedLayout = {
	tabs: [
		{
			id: "tab1",
			root: {
				type: "split",
				direction: "row",
				sizes: [50, 50],
				children: [
					{ type: "leaf", terminalId: ONE },
					{ type: "leaf", terminalId: TWO },
				],
			},
		},
	],
};

/** Answers the layout GET and the terminal list; records every call. */
function stubWorkArea(options: {
	layout?: unknown;
	terminals: Terminal[];
	profile?: CourseProfile;
	/** Holds every create until the promise settles, to see the state in between. */
	createGate?: Promise<void>;
	/** Answers every create with this status instead of a new terminal. */
	createStatus?: number;
}) {
	const created = terminal("66666666-6666-4666-8666-666666666666", "zsh");
	// Like the API, a created terminal then appears in the list.
	const list = [...options.terminals];
	const fetchMock = stubFetch(async (url, init) => {
		if (url === "/me/settings") {
			return new Response(
				JSON.stringify(meSettingsBody(options.profile ?? "agentic")),
				{
					status: 200,
				},
			);
		}
		if (url.endsWith("/layout")) {
			if (init?.method === "PUT")
				return new Response(null, { status: 204, headers: { etag: '"1"' } });
			if (!options.layout)
				return new Response(null, { status: 204, headers: { etag: '"0"' } });
			return new Response(JSON.stringify(options.layout), { status: 200 });
		}
		if (url.includes("/terminals")) {
			if (init?.method === "POST") {
				await options.createGate;
				if (options.createStatus) {
					return {
						status: options.createStatus,
						ok: false,
						json: async () => ({}),
					} as Response;
				}
				list.push(created);
				return { status: 201, ok: true, json: async () => created } as Response;
			}
			if (init?.method === "DELETE") {
				const gone = url.split("/").pop();
				const at = list.findIndex((item) => item.id === gone);
				if (at >= 0) list.splice(at, 1);
				return { status: 204, ok: true } as Response;
			}
			return {
				status: 200,
				ok: true,
				json: async () => ({ terminals: list }),
			} as Response;
		}
		if (url.includes("/diff")) {
			return {
				status: 200,
				ok: true,
				json: async () => ({
					status: "M",
					before: "a\n",
					after: "b\n",
					binary: false,
					tooLarge: false,
				}),
			} as Response;
		}
		throw new Error(`unexpected request: ${url}`);
	});
	return { fetchMock, created };
}

function renderArea(
	props: Partial<
		Pick<
			Parameters<typeof WorkArea>[0],
			| "openPath"
			| "openLine"
			| "openPreviewPort"
			| "onOpenedFromUrl"
			| "selectTerminalId"
			| "revealToolId"
			| "onSelectedFromUrl"
		>
	> = {},
) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const store = createLayoutStore();
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<LayoutStoreContext.Provider value={store}>
					<WorkArea
						workspaceId={WORKSPACE}
						projectId={PROJECT}
						projectPath="~/projects/todo-api"
						{...props}
					/>
				</LayoutStoreContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, store };
}

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

test("the saved layout is rendered as one tab with two panes", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId("terminal-group-tab1")).toBeTruthy());
	expect(screen.getByTestId(`terminal-leaf-${ONE}`)).toBeTruthy();
	expect(screen.getByTestId(`terminal-leaf-${TWO}`)).toBeTruthy();
	// The tab is named after the first pane's terminal.
	expect(screen.getByTestId("work-tabs").textContent).toContain("zsh");
	expect(screen.getByTestId("tab-tab1")).toBeTruthy();
});

test("a terminal the server knows about but the layout does not gets its own tab", async () => {
	stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId(`terminal-leaf-${TWO}`)).toBeTruthy());
	expect(screen.getAllByRole("tab")).toHaveLength(2);
});

test("a terminal that is gone loses its pane", async () => {
	stubWorkArea({ layout: savedLayout, terminals: [terminal(ONE, "zsh")] });
	renderArea();

	await waitFor(() => expect(screen.getByTestId(`terminal-leaf-${ONE}`)).toBeTruthy());
	expect(screen.queryByTestId(`terminal-leaf-${TWO}`)).toBeNull();
});

test("a shell that ends in the focused pane hands focus to New", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "zsh")],
	});
	renderArea();
	const shell = await screen.findByTestId(`fake-shell-${ONE}`);
	shell.focus();
	fireEvent.click(shell);
	expect(document.activeElement).toBe(screen.getByTestId("launcher"));
});

test("two panes of one split ending together leave focus on New (SPEC.md §9.7)", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "zsh")],
	});
	renderArea();
	const first = await screen.findByTestId(`fake-shell-${ONE}`);
	first.focus();
	// As a terminals restart ends both: the second ends with focus already moved.
	fireEvent.click(first);
	fireEvent.click(screen.getByTestId(`fake-shell-${TWO}`));
	const launcher = screen.getByTestId("launcher");
	expect(document.activeElement).toBe(launcher);
	await waitFor(() => expect(screen.queryByTestId(`terminal-leaf-${ONE}`)).toBeNull());
	expect(document.activeElement).toBe(launcher);
});

test("a shell that ends in the only pane hands focus to New", async () => {
	stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [terminal(ONE, "zsh")],
	});
	renderArea();
	const shell = await screen.findByTestId(`fake-shell-${ONE}`);
	shell.focus();
	fireEvent.click(shell);
	expect(document.activeElement).toBe(screen.getByTestId("launcher"));
});

test("Close in a pane's menu moves the keyboard to the next pane (SPEC.md §25.8)", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();
	const actions = await screen.findByTestId(`terminal-actions-${ONE}`);
	actions.focus();
	fireEvent.keyDown(actions, { key: "Enter" });
	fireEvent.click(screen.getByTestId("terminal-close"));
	await waitFor(() =>
		expect(document.activeElement).toBe(screen.getByTestId(`fake-input-${TWO}`)),
	);
});

test("a shell that ends in another pane leaves focus where it is", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "zsh")],
	});
	renderArea();
	const typing = await screen.findByTestId(`fake-shell-${TWO}`);
	typing.focus();
	fireEvent.click(screen.getByTestId(`fake-shell-${ONE}`));
	expect(document.activeElement).toBe(typing);
});

test("an ended terminal keeps its pane and marks the tab as ended", async () => {
	stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [terminal(ONE, "zsh", "2026-01-02T00:00:00.000Z")],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId(`terminal-ended-${ONE}`)).toBeTruthy());
});

test("the launcher opens a terminal for this project and gives it a tab", async () => {
	const { fetchMock, created } = stubWorkArea({ terminals: [] });
	renderArea();

	await waitFor(() => expect(screen.getByTestId("launcher")).toBeTruthy());
	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	fireEvent.click(screen.getByTestId("launcher-terminal"));

	await waitFor(() =>
		expect(screen.getByTestId(`terminal-leaf-${created.id}`)).toBeTruthy(),
	);
	const post = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
	expect(JSON.parse(String(post?.[1]?.body))).toEqual({ projectId: PROJECT });
});

/** Radix returns focus on a timeout, so wait that turn out before asserting. */
async function flushCloseFocus() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

test("a terminal, Claude Code, or Codex opened from New is the focused pane", async () => {
	for (const item of [
		"launcher-terminal",
		"launcher-claude",
		"launcher-claude-gui",
		"launcher-codex",
	] as const) {
		cleanup();
		vi.unstubAllGlobals();
		const { created } = stubWorkArea({
			layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
			terminals: [terminal(ONE, "zsh")],
		});
		renderArea();
		await waitFor(() =>
			expect(screen.getByTestId(`terminal-leaf-${ONE}`)).toBeTruthy(),
		);

		fireEvent.pointerDown(screen.getByTestId("launcher"), {
			button: 0,
			ctrlKey: false,
		});
		fireEvent.click(screen.getByTestId(item));

		const pane = await screen.findByTestId(`terminal-pane-${created.id}`);
		expect(pane.getAttribute("data-focus-on-mount")).toBe("true");
		expect(screen.getByTestId(`terminal-leaf-${created.id}`).className).toContain(
			"is-focused",
		);
		expect(screen.getByTestId(`terminal-leaf-${ONE}`).className).not.toContain(
			"is-focused",
		);
		await flushCloseFocus();
		expect(document.activeElement).not.toBe(screen.getByTestId("launcher"));
	}
});

test("the New menu has no File placeholder", async () => {
	stubWorkArea({ terminals: [] });
	renderArea();
	await waitFor(() => expect(screen.getByTestId("launcher")).toBeTruthy());
	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });

	const menu = screen.getByRole("menu");
	expect(menu.textContent).not.toContain("File — Epic 7");
	expect(menu.querySelector("[role=separator]")).toBeNull();
	expect(screen.getByTestId("launcher-terminal")).toBeTruthy();
	expect(screen.getByTestId("launcher-preview")).toBeTruthy();
});

test("dismissing the New menu with the pointer does not focus New", async () => {
	stubWorkArea({ terminals: [] });
	renderArea();
	const launcher = await screen.findByTestId("launcher");
	fireEvent.pointerDown(launcher, { button: 0, ctrlKey: false });
	await flushCloseFocus();
	expect(screen.getByRole("menu")).toBeTruthy();

	fireEvent.pointerDown(document.body, { button: 0, ctrlKey: false });
	await flushCloseFocus();

	expect(screen.queryByRole("menu")).toBeNull();
	expect(document.activeElement).not.toBe(launcher);
});

test("closing the New menu from the keyboard focuses New", async () => {
	stubWorkArea({ terminals: [] });
	renderArea();
	const launcher = await screen.findByTestId("launcher");
	launcher.focus();
	fireEvent.keyDown(launcher, { key: "Enter" });
	expect(screen.getByRole("menu")).toBeTruthy();

	fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
	await flushCloseFocus();

	expect(screen.queryByRole("menu")).toBeNull();
	expect(document.activeElement).toBe(launcher);
});

test("Claude Code and Codex post the agent enum and no command", async () => {
	const { fetchMock } = stubWorkArea({ terminals: [] });
	renderArea();

	await waitFor(() => expect(screen.getByTestId("launcher")).toBeTruthy());

	for (const agent of ["claude", "codex"] as const) {
		fireEvent.pointerDown(screen.getByTestId("launcher"), {
			button: 0,
			ctrlKey: false,
		});
		fireEvent.click(screen.getByTestId(`launcher-${agent}`));
		await waitFor(() =>
			expect(
				fetchMock.mock.calls.some((call) => {
					if (call[1]?.method !== "POST") return false;
					return JSON.parse(String(call[1]?.body)).agent === agent;
				}),
			).toBe(true),
		);
	}

	const bodies = fetchMock.mock.calls
		.filter((call) => call[1]?.method === "POST")
		.map((call) => JSON.parse(String(call[1]?.body)) as Record<string, unknown>);
	expect(bodies).toEqual([
		{ projectId: PROJECT, agent: "claude" },
		{ projectId: PROJECT, agent: "codex" },
	]);
	expect(bodies.every((body) => !("command" in body))).toBe(true);
});

test("Claude Code and Codex tabs share the agent icon and those labels", async () => {
	const shell = "66666666-6666-4666-8666-666666666666";
	stubWorkArea({
		layout: {
			tabs: [
				{ id: "tab1", root: { type: "leaf", terminalId: ONE } },
				{ id: "tab2", root: { type: "leaf", terminalId: TWO } },
				{ id: "tab3", root: { type: "leaf", terminalId: shell } },
			],
		},
		terminals: [
			{ ...terminal(ONE, "Terminal 1"), agent: "claude" },
			{ ...terminal(TWO, "Terminal 2"), agent: "codex" },
			terminal(shell, "zsh"),
		],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId("tab-tab1")).toBeTruthy());
	const claude = screen.getByTestId("tab-tab1");
	const codex = screen.getByTestId("tab-tab2");
	const ordinary = screen.getByTestId("tab-tab3");
	expect(claude.textContent).toContain("Claude Code (TUI)");
	expect(claude.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe("agent");
	expect(codex.textContent).toContain("Codex (TUI)");
	expect(codex.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe("agent");
	expect(ordinary.textContent).toContain("zsh");
	expect(ordinary.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(
		"terminal",
	);
});

test("closing a tab with one terminal deletes it without asking", async () => {
	const { fetchMock } = stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [terminal(ONE, "zsh")],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId("tab-tab1-close")).toBeTruthy());
	fireEvent.click(screen.getByTestId("tab-tab1-close"));

	await waitFor(() =>
		expect(
			fetchMock.mock.calls.some(
				(call) => call[1]?.method === "DELETE" && String(call[0]).endsWith(ONE),
			),
		).toBe(true),
	);
	// The pane goes when the refreshed list no longer has the terminal.
	await waitFor(() => expect(screen.queryByTestId("terminal-group-tab1")).toBeNull());
});

test("closing a tab with two live terminals asks first", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId("tab-tab1-close")).toBeTruthy());
	fireEvent.click(screen.getByTestId("tab-tab1-close"));

	expect(screen.getByRole("alertdialog").textContent).toContain("Close this tab?");
	expect(screen.getByTestId("terminal-group-tab1")).toBeTruthy();
});

/** SPEC.md §8.3: the warning counts the terminals the close would end. */
test("the close-tab warning counts live terminals, not ended ones", async () => {
	const THREE = "77777777-7777-4777-8777-777777777777";
	stubWorkArea({
		layout: {
			tabs: [
				{
					id: "tab1",
					root: {
						type: "split",
						direction: "row",
						sizes: [34, 33, 33],
						children: [
							{ type: "leaf", terminalId: ONE },
							{ type: "leaf", terminalId: TWO },
							{ type: "leaf", terminalId: THREE },
						],
					},
				},
			],
		},
		terminals: [
			terminal(ONE, "zsh"),
			terminal(TWO, "npm"),
			terminal(THREE, "vim", "2026-01-02T00:00:00.000Z"),
		],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId("tab-tab1-close")).toBeTruthy());
	fireEvent.click(screen.getByTestId("tab-tab1-close"));

	const text = screen.getByRole("alertdialog").textContent ?? "";
	expect(text).toContain("It has 2 terminals.");
	expect(text).not.toContain("3 terminals");
});

test("confirming a tab close returns the keyboard to the tab now shown", async () => {
	const THREE = "77777777-7777-4777-8777-777777777777";
	stubWorkArea({
		layout: {
			tabs: [
				...savedLayout.tabs,
				{ id: "tab2", root: { type: "leaf", terminalId: THREE } },
			],
		},
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm"), terminal(THREE, "vim")],
	});
	renderArea();

	await waitFor(() => expect(screen.getByTestId("tab-tab1-close")).toBeTruthy());
	fireEvent.click(screen.getByTestId("tab-tab1-close"));
	fireEvent.click(screen.getByRole("button", { name: "Close tab" }));

	const next = screen.getByTestId("tab-tab2");
	await waitFor(() => expect(document.activeElement).toBe(next));
	expect(next.getAttribute("aria-selected")).toBe("true");
});

test("a file the URL asks for opens on a full strip", async () => {
	// SPEC.md §14.9: there is no cap, so the link always opens.
	const tabs = Array.from({ length: 16 }, (_, index) => ({
		id: `file:src/file${index}.ts`,
		root: { type: "file", path: `src/file${index}.ts` },
	}));
	stubWorkArea({ layout: { tabs }, terminals: [] });
	renderArea({ openPath: "src/new.ts", openLine: 4 });

	expect(await screen.findByTestId("tab-file:src/new.ts")).toBeTruthy();
	expect(screen.queryByText(/Too many tabs are open/)).toBeNull();
});

test("a preview the URL asks for opens, then the route is told to clear it (SPEC.md §14.6)", async () => {
	// Left in the URL, the port would reopen the tab on every reload, even
	// after the student closed it.
	stubWorkArea({ layout: { tabs: [] }, terminals: [] });
	const opened = vi.fn();
	const { store } = renderArea({
		openPreviewPort: 3000,
		onOpenedFromUrl: opened,
	});

	await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
	expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual(["preview:3000"]);
	expect(store.getState().activeTabId).toBe("preview:3000");
});

test("a file the URL asks for opens, then the route is told to clear it (SPEC.md §14.9)", async () => {
	// Left in the URL, the path would reopen the tab on every reload, even
	// after the student closed it.
	stubWorkArea({ layout: { tabs: [] }, terminals: [] });
	const opened = vi.fn();
	const { store } = renderArea({
		openPath: "src/new.ts",
		openLine: 4,
		onOpenedFromUrl: opened,
	});

	await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
	expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual([
		"file:src/new.ts",
	]);
	expect(store.getState().activeTabId).toBe("file:src/new.ts");
});

test("a saved layout does not wipe out a file the URL asks for (SPEC.md §14.9)", async () => {
	// The route is only told once the saved layout is in and the tab is open.
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	const opened = vi.fn();
	const { store } = renderArea({ openPath: "src/new.ts", onOpenedFromUrl: opened });

	await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
	expect(store.getState().layout.tabs.some((tab) => tab.id === "file:src/new.ts")).toBe(
		true,
	);
});

test("a saved diff tab loads as the file's own tab", async () => {
	// SPEC.md §8.3: one path has one tab, and a diff is a view of that tab.
	const tabs = [
		{ id: "file:src/app.ts", root: { type: "file", path: "src/app.ts" } },
		{ id: "diff:src/app.ts", root: { type: "diff", path: "src/app.ts" } },
	];
	stubWorkArea({ layout: { tabs }, terminals: [] });
	renderArea();

	expect(await screen.findByTestId("tab-file:src/app.ts")).toBeTruthy();
	expect(screen.queryByTestId("tab-diff:src/app.ts")).toBeNull();
});

/** Each tab body is the panel its tab's aria-controls names. */
test("each tab panel is named by its tab", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();
	await waitFor(() => expect(screen.getByTestId("terminal-group-tab1")).toBeTruthy());
	const tab = screen.getByTestId("tab-tab1");
	const panel = screen.getByTestId("terminal-group-tab1");
	await waitFor(() => expect(panel.id).toBe(tab.getAttribute("aria-controls")));
	expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
	expect(screen.getByRole("tabpanel", { name: /zsh/ })).toBe(panel);
});

/** Move to new tab puts the pane in a tab after its own and focuses it. */
test("Move to new tab gives the pane a tab of its own", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();
	await waitFor(() => expect(screen.getByTestId(`terminal-leaf-${TWO}`)).toBeTruthy());
	const trigger = screen.getByTestId(`terminal-actions-${TWO}`);
	trigger.focus();
	fireEvent.keyDown(trigger, { key: "Enter" });
	fireEvent.click(screen.getByTestId("terminal-move-to-new-tab"));
	await waitFor(() => expect(screen.getAllByRole("tab")).toHaveLength(2));
	const tabs = screen.getAllByRole("tab");
	expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
	expect(
		screen.getByTestId(`terminal-pane-${TWO}`).getAttribute("data-focus-on-mount"),
	).toBe("true");
	const first = screen.getByTestId("terminal-group-tab1");
	expect(first.contains(screen.getByTestId(`terminal-leaf-${ONE}`))).toBe(true);
});

/** Leave terminal in the menu does what Alt+Shift+Q does. */
test("Leave terminal moves the keyboard to the active tab", async () => {
	stubWorkArea({
		layout: savedLayout,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	renderArea();
	await waitFor(() => expect(screen.getByTestId(`terminal-leaf-${ONE}`)).toBeTruthy());
	const trigger = screen.getByTestId(`terminal-actions-${ONE}`);
	trigger.focus();
	fireEvent.keyDown(trigger, { key: "Enter" });
	fireEvent.click(screen.getByTestId("terminal-leave"));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(document.activeElement).toBe(screen.getByTestId("tab-tab1"));
});

/** The empty screen waits for the terminal list, so switching never flashes it. */
test("the empty work area stays hidden while the terminal list loads", async () => {
	let answer: (response: Response) => void = () => {};
	vi.stubGlobal(
		"fetch",
		vi.fn((input: string) => {
			if (String(input).endsWith("/layout")) {
				return Promise.resolve({ status: 204, ok: true } as Response);
			}
			if (String(input) === "/me/settings") {
				return Promise.resolve(new Response("{}", { status: 404 }));
			}
			return new Promise<Response>((resolve) => {
				answer = resolve;
			});
		}),
	);
	renderArea();
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	expect(screen.queryByText("No terminals open")).toBeNull();
	answer({ status: 200, ok: true, json: async () => ({ terminals: [] }) } as Response);
	await screen.findByText("No terminals open");
});

/** The empty work area offers a terminal and each agent's chat (SPEC.md §8.3). */
test("the empty work area opens a terminal, a Claude chat or a Codex chat from its buttons", async () => {
	const { fetchMock } = stubWorkArea({ terminals: [] });
	renderArea();

	await screen.findByText("No terminals open");
	expect(screen.getByTestId("launcher").getAttribute("aria-label")).toBe("New tab");
	// The main action is the primary button; the agents stay secondary.
	expect(screen.getByTestId("empty-open-terminal").className).toContain("bg-accent");
	expect(screen.getByTestId("empty-open-claude").className).not.toContain("bg-accent");
	expect(screen.getByTestId("empty-open-codex").className).not.toContain("bg-accent");
	expect(
		screen.getByText(
			"Open a terminal or start a coding agent. The + in the tab bar also opens a terminal version of each agent, and previews.",
		),
	).toBeDefined();
	expect(screen.queryByRole("button", { name: "Start Claude Code" })).toBeNull();

	const posts = () =>
		fetchMock.mock.calls
			.filter((call) => call[1]?.method === "POST")
			.map((call) => JSON.parse(String(call[1]?.body)));
	fireEvent.click(await screen.findByRole("button", { name: "Claude Code chat" }));
	await waitFor(() => expect(posts()).toHaveLength(1));
	expect(posts()[0]).toEqual({ projectId: PROJECT, kind: "chat", agent: "claude" });

	cleanup();
	const codex = stubWorkArea({ terminals: [] });
	renderArea();
	fireEvent.click(await screen.findByRole("button", { name: "Codex chat" }));
	await waitFor(() => {
		const post = codex.fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
		expect(JSON.parse(String(post?.[1]?.body))).toEqual({
			projectId: PROJECT,
			kind: "chat",
			agent: "codex",
		});
	});

	cleanup();
	const second = stubWorkArea({ terminals: [] });
	renderArea();
	fireEvent.click(await screen.findByRole("button", { name: "Open a terminal" }));
	await waitFor(() => {
		const post = second.fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
		expect(JSON.parse(String(post?.[1]?.body))).toEqual({ projectId: PROJECT });
	});
});

/** SPEC.md §24.6: a bidirectional mark in a file name never reaches the screen. */
test("file tabs and file panes draw names without bidirectional marks", async () => {
	const lone = "src/gpj.‮txt";
	const inSplit = "src/‮evil.ts";
	stubWorkArea({
		layout: {
			tabs: [
				{ id: `file:${lone}`, root: { type: "file", path: lone } },
				{
					id: "tab1",
					root: {
						type: "split",
						direction: "row",
						sizes: [50, 50],
						children: [
							{ type: "leaf", terminalId: ONE },
							{ type: "file", path: inSplit },
						],
					},
				},
			],
		},
		terminals: [terminal(ONE, "zsh")],
	});
	renderArea();

	const tab = await screen.findByTestId(`tab-file:${lone}`);
	expect(tab.textContent).toBe("gpj.txt");
	expect(tab.getAttribute("title")).toBe("src/gpj.txt");
	const frame = await screen.findByTestId(`file-frame-${inSplit}`);
	expect(screen.getByTestId(`file-frame-handle-${inSplit}`).textContent).toBe(
		"evil.ts",
	);
	expect(frame.getAttribute("aria-label")).not.toContain("‮");
	expect(
		screen.getByTestId(`file-frame-actions-${inSplit}`).getAttribute("aria-label"),
	).toBe("Actions for evil.ts");
});

/** Closing a tab never throws away edits that are not on disk. */
test("closing a tab that holds a file with unsaved edits asks first", async () => {
	const path = "src/app.ts";
	const lone = "src/lib.ts";
	stubWorkArea({
		layout: {
			tabs: [
				{
					id: "tab1",
					root: {
						type: "split",
						direction: "row",
						sizes: [50, 50],
						children: [
							{ type: "leaf", terminalId: ONE },
							{ type: "file", path },
						],
					},
				},
				{ id: `file:${lone}`, root: { type: "file", path: lone } },
			],
		},
		terminals: [terminal(ONE, "zsh")],
	});
	const { store } = renderArea();
	await screen.findByTestId("tab-tab1-close");
	// What an editor reports when auto-save is off and the student types.
	act(() => store.getState().setTabUnsaved(`file:${path}`, true));
	act(() => store.getState().setTabUnsaved(`file:${lone}`, true));

	fireEvent.click(screen.getByTestId("tab-tab1-close"));
	expect(screen.getByRole("alertdialog").textContent).toContain(
		"app.ts has changes that are not saved.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(screen.getByTestId("terminal-group-tab1")).toBeTruthy();

	fireEvent.click(screen.getByTestId(`tab-file:${lone}-close`));
	expect(screen.getByRole("alertdialog").textContent).toContain(
		"lib.ts has changes that are not saved.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
	await waitFor(() => expect(screen.queryByTestId(`tab-file:${lone}`)).toBeNull());
});

/** Closing a file's pane from its menu asks as its tab would (SPEC.md §8.3). */
test("Close in an unsaved file pane's menu asks first, and only then closes", async () => {
	const path = "src/app.ts";
	stubWorkArea({
		layout: {
			tabs: [
				{
					id: "tab1",
					root: {
						type: "split",
						direction: "row",
						sizes: [50, 50],
						children: [
							{ type: "leaf", terminalId: ONE },
							{ type: "file", path },
						],
					},
				},
			],
		},
		terminals: [terminal(ONE, "zsh")],
	});
	const { store } = renderArea();
	const actions = await screen.findByTestId(`file-frame-actions-${path}`);
	act(() => store.getState().setTabUnsaved(`file:${path}`, true));
	const closeFromMenu = () => {
		actions.focus();
		fireEvent.keyDown(actions, { key: "Enter" });
		fireEvent.click(screen.getByTestId("file-frame-close"));
	};

	closeFromMenu();
	const dialog = await screen.findByRole("alertdialog");
	expect(dialog.textContent).toContain("Close this file?");
	expect(dialog.textContent).toContain(
		"app.ts has changes that are not saved. Closing the file discards them.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
	expect(screen.getByTestId(`file-frame-${path}`)).toBeTruthy();

	closeFromMenu();
	fireEvent.click(await screen.findByRole("button", { name: "Close file" }));
	await waitFor(() => expect(screen.queryByTestId(`file-frame-${path}`)).toBeNull());
	expect(screen.queryByRole("alertdialog")).toBeNull();
	expect(screen.getByTestId("terminal-group-tab1")).toBeTruthy();
	await waitFor(() =>
		expect(document.activeElement).toBe(screen.getByTestId(`fake-input-${ONE}`)),
	);
});

test("closing a lone unsaved file with no New control to focus does not leave the keyboard on the page body (SPEC.md §25.8)", async () => {
	const path = "src/app.ts";
	stubWorkArea({
		layout: {
			tabs: [
				{ id: `file:${path}`, root: { type: "file", path } },
				{ id: "tab1", root: { type: "leaf", terminalId: ONE } },
			],
		},
		terminals: [terminal(ONE, "zsh")],
	});
	const { store } = renderArea();
	const actions = await screen.findByTestId(`file-frame-actions-${path}`);
	act(() => store.getState().setTabUnsaved(`file:${path}`, true));
	// The New control cannot take the keyboard, and the file has no neighbour.
	screen.getByTestId("launcher").setAttribute("disabled", "");
	const before = screen.getByTestId("tab-tab1");
	before.focus();
	fireEvent.keyDown(actions, { key: "Enter" });
	fireEvent.click(screen.getByTestId("file-frame-close"));
	fireEvent.click(await screen.findByRole("button", { name: "Close file" }));
	await waitFor(() => expect(screen.queryByTestId(`file-frame-${path}`)).toBeNull());
	// The dialog's usual return runs: back to what had focus before the menu.
	await waitFor(() => expect(document.activeElement).toBe(before));
});

test("Close in a saved file pane's menu closes it without asking", async () => {
	const path = "src/app.ts";
	stubWorkArea({
		layout: {
			tabs: [
				{
					id: "tab1",
					root: {
						type: "split",
						direction: "row",
						sizes: [50, 50],
						children: [
							{ type: "leaf", terminalId: ONE },
							{ type: "file", path },
						],
					},
				},
			],
		},
		terminals: [terminal(ONE, "zsh")],
	});
	renderArea();
	const actions = await screen.findByTestId(`file-frame-actions-${path}`);
	actions.focus();
	fireEvent.keyDown(actions, { key: "Enter" });
	fireEvent.click(screen.getByTestId("file-frame-close"));
	await waitFor(() => expect(screen.queryByTestId(`file-frame-${path}`)).toBeNull());
	expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("the empty screen's agent buttons are named as chats, and their visible text is the agent's name", async () => {
	stubWorkArea({ terminals: [] });
	renderArea();

	const claude = await screen.findByRole("button", { name: "Claude Code chat" });
	const codex = screen.getByRole("button", { name: "Codex chat" });
	expect(claude.textContent).toBe("Claude Code chat");
	expect(codex.textContent).toBe("Codex chat");
	expect(claude.querySelector(".sr-only")?.textContent).toBe("chat");
	// The terminal, then Claude, then Codex: the order the page reads and tabs.
	expect(
		screen
			.getAllByRole("button")
			.filter((button) => button.dataset.testid?.startsWith("empty-open-"))
			.map((button) => button.dataset.testid),
	).toEqual(["empty-open-terminal", "empty-open-claude", "empty-open-codex"]);
});

test("while a tab is being made from the empty screen all three buttons are off, so a second press opens nothing", async () => {
	let release: () => void = () => {};
	const createGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { fetchMock } = stubWorkArea({ terminals: [], createGate });
	renderArea();

	const claude = await screen.findByTestId("empty-open-claude");
	const posts = () => fetchMock.mock.calls.filter((call) => call[1]?.method === "POST");
	fireEvent.click(claude);
	await waitFor(() => expect(claude.getAttribute("aria-busy")).toBe("true"));
	// The pressed button stays focusable but ignores a second press; the others are disabled.
	fireEvent.click(claude);
	expect(
		(screen.getByTestId("empty-open-terminal") as HTMLButtonElement).disabled,
	).toBe(true);
	expect((screen.getByTestId("empty-open-codex") as HTMLButtonElement).disabled).toBe(
		true,
	);
	fireEvent.click(screen.getByTestId("empty-open-codex"));
	expect(posts()).toHaveLength(1);

	release();
	await waitFor(() => expect(screen.queryByTestId("empty-open-claude")).toBeNull());
	expect(posts()).toHaveLength(1);
});

test("the empty screen's buttons come back when the tab could not be made", async () => {
	stubWorkArea({ terminals: [], createStatus: 500 });
	renderArea();

	const claude = await screen.findByTestId("empty-open-claude");
	fireEvent.click(claude);
	await waitFor(() => expect(claude.getAttribute("aria-busy")).toBeNull());
	for (const id of ["empty-open-terminal", "empty-open-claude", "empty-open-codex"]) {
		const button = screen.getByTestId(id) as HTMLButtonElement;
		expect(button.disabled).toBe(false);
		expect(button.getAttribute("aria-busy")).toBeNull();
	}
});

test("Traditional hides the agent launchers and the empty screen's agent buttons, and says what is left", async () => {
	stubWorkArea({ terminals: [], profile: "traditional" });
	renderArea();

	await screen.findByText("No terminals open");
	await waitFor(() => expect(screen.queryByTestId("empty-open-claude")).toBeNull());
	expect(screen.queryByTestId("empty-open-codex")).toBeNull();
	expect(screen.getByTestId("empty-open-terminal")).toBeTruthy();
	expect(
		screen.getByText("Open a terminal. The + in the tab bar also opens previews."),
	).toBeTruthy();

	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	expect(await screen.findByTestId("launcher-terminal")).toBeTruthy();
	expect(screen.getByTestId("launcher-preview")).toBeTruthy();
	expect(screen.queryByTestId("launcher-claude")).toBeNull();
	expect(screen.queryByTestId("launcher-claude-gui")).toBeNull();
	expect(screen.queryByTestId("launcher-codex")).toBeNull();
	expect(screen.queryByTestId("launcher-codex-gui")).toBeNull();
});

test("Agentic keeps the agent launchers once the profile is known", async () => {
	const { fetchMock } = stubWorkArea({ terminals: [], profile: "agentic" });
	renderArea();

	await screen.findByText("No terminals open");
	await waitFor(() =>
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(
			"/me/settings",
		),
	);
	await flushCloseFocus();
	expect(screen.getByTestId("empty-open-claude")).toBeTruthy();
	expect(screen.getByTestId("empty-open-codex")).toBeTruthy();
	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	const menu = await screen.findByRole("menu", { name: "New tab" });
	// Each agent's GUI and TUI, in the same words and order for both.
	expect(
		within(menu)
			.getAllByRole("menuitem")
			.map((item) => item.textContent),
	).toEqual([
		"TerminalCtrlAltT",
		"Claude Code (GUI)",
		"Claude Code (TUI)",
		"Codex (GUI)",
		"Codex (TUI)",
		"Preview",
	]);
});

test("Codex (GUI) creates a chat terminal for Codex, and (TUI) does not", async () => {
	const { fetchMock } = stubWorkArea({ terminals: [] });
	renderArea();
	await waitFor(() => expect(screen.getByTestId("launcher")).toBeTruthy());
	const posts = () =>
		fetchMock.mock.calls
			.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
			.filter((call) => String(call[0]).includes("/terminals"))
			.map((call) => JSON.parse(String((call[1] as RequestInit).body)));

	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	fireEvent.click(await screen.findByTestId("launcher-codex-gui"));
	await waitFor(() => expect(posts()).toHaveLength(1));
	expect(posts()[0]).toEqual({ projectId: PROJECT, kind: "chat", agent: "codex" });
	await flushCloseFocus();

	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	fireEvent.click(await screen.findByTestId("launcher-codex"));
	await waitFor(() => expect(posts()).toHaveLength(2));
	expect(posts()[1]).toEqual({ projectId: PROJECT, agent: "codex" });
});

test("a Codex chat tab reads Codex (GUI), and Resume continues it with Codex", async () => {
	const { fetchMock } = stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [
			{
				...terminal(ONE, "Terminal 1", "2026-01-02T00:00:00.000Z"),
				agent: "codex",
				kind: "chat",
			},
		],
	});
	renderArea();
	await waitFor(() => expect(screen.getByTestId(`terminal-ended-${ONE}`)).toBeTruthy());
	expect(screen.getByTestId("tab-tab1").textContent).toContain("Codex (GUI)");
	fireEvent.click(screen.getByRole("button", { name: "Resume chat" }));
	const posts = () =>
		fetchMock.mock.calls
			.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
			.filter((call) => String(call[0]).includes("/terminals"))
			.map((call) => JSON.parse(String((call[1] as RequestInit).body)));
	await waitFor(() => expect(posts()).toHaveLength(1));
	expect(posts()[0]).toEqual({
		projectId: PROJECT,
		kind: "chat",
		agent: "codex",
		resumeChatOf: ONE,
	});
});

test("Claude Code (GUI) creates a chat terminal for Claude, and (TUI) does not", async () => {
	const { fetchMock } = stubWorkArea({ terminals: [] });
	renderArea();
	await waitFor(() => expect(screen.getByTestId("launcher")).toBeTruthy());
	const posts = () =>
		fetchMock.mock.calls
			.filter((call) => (call[1] as RequestInit | undefined)?.method === "POST")
			.filter((call) => String(call[0]).includes("/terminals"))
			.map((call) => JSON.parse(String((call[1] as RequestInit).body)));

	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	fireEvent.click(await screen.findByTestId("launcher-claude-gui"));
	await waitFor(() => expect(posts()).toHaveLength(1));
	expect(posts()[0]).toMatchObject({ kind: "chat", agent: "claude" });
	await flushCloseFocus();

	fireEvent.pointerDown(screen.getByTestId("launcher"), { button: 0, ctrlKey: false });
	fireEvent.click(await screen.findByTestId("launcher-claude"));
	await waitFor(() => expect(posts()).toHaveLength(2));
	expect(posts()[1]).toMatchObject({ agent: "claude" });
	expect(posts()[1]).not.toHaveProperty("kind");
});

test("a chat tab reads GUI, and Resume continues an ended chat in its place", async () => {
	const { fetchMock, created } = stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [
			{
				...terminal(ONE, "Terminal 1", "2026-01-02T00:00:00.000Z"),
				agent: "claude",
				kind: "chat",
			},
		],
	});
	renderArea();
	await waitFor(() => expect(screen.getByTestId(`terminal-ended-${ONE}`)).toBeTruthy());
	expect(screen.getByTestId("tab-tab1").textContent).toContain("Claude Code (GUI)");
	fireEvent.click(screen.getByRole("button", { name: "Resume chat" }));
	const calls = () =>
		fetchMock.mock.calls.filter((call) => String(call[0]).includes("/terminals"));
	await waitFor(() =>
		expect(
			calls().some((call) => (call[1] as RequestInit | undefined)?.method === "DELETE"),
		).toBe(true),
	);
	const post = calls().find(
		(call) => (call[1] as RequestInit | undefined)?.method === "POST",
	);
	expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))).toEqual({
		projectId: PROJECT,
		kind: "chat",
		agent: "claude",
		resumeChatOf: ONE,
	});
	const deleted = calls().find(
		(call) => (call[1] as RequestInit | undefined)?.method === "DELETE",
	);
	expect(String(deleted?.[0])).toContain(ONE);
	// The new chat takes the ended one's place.
	await waitFor(() =>
		expect(screen.getByTestId(`terminal-leaf-${created.id}`)).toBeTruthy(),
	);
});

test("New chat on an ended chat starts a fresh chat in its place and keeps the ended record", async () => {
	const { fetchMock, created } = stubWorkArea({
		layout: { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] },
		terminals: [
			{
				...terminal(ONE, "Terminal 1", "2026-01-02T00:00:00.000Z"),
				agent: "claude",
				kind: "chat",
			},
		],
	});
	renderArea();
	await waitFor(() => expect(screen.getByTestId(`terminal-ended-${ONE}`)).toBeTruthy());
	fireEvent.click(screen.getByRole("button", { name: "New chat" }));
	const calls = () =>
		fetchMock.mock.calls.filter((call) => String(call[0]).includes("/terminals"));
	await waitFor(() =>
		expect(
			calls().some((call) => (call[1] as RequestInit | undefined)?.method === "POST"),
		).toBe(true),
	);
	const post = calls().find(
		(call) => (call[1] as RequestInit | undefined)?.method === "POST",
	);
	// No resumeChatOf: the new chat starts with no earlier conversation.
	expect(JSON.parse(String((post?.[1] as RequestInit | undefined)?.body))).toEqual({
		projectId: PROJECT,
		kind: "chat",
		agent: "claude",
	});
	await waitFor(() =>
		expect(screen.getByTestId(`terminal-leaf-${created.id}`)).toBeTruthy(),
	);
	expect(screen.queryByTestId(`terminal-ended-${ONE}`)).toBeNull();
	expect(
		calls().some((call) => (call[1] as RequestInit | undefined)?.method === "DELETE"),
	).toBe(false);
});

const chatLayout = { tabs: [{ id: "tab1", root: { type: "leaf", terminalId: ONE } }] };
const liveChat: Terminal = {
	...terminal(ONE, "Terminal 1"),
	agent: "claude",
	kind: "chat",
};

/** Open a pane's Split right or Split down submenu from the keyboard. */
async function openSplit(paneId: string, which: "split-right" | "split-down") {
	fireEvent.pointerDown(await screen.findByTestId(`terminal-actions-${paneId}`), {
		button: 0,
		ctrlKey: false,
	});
	fireEvent.keyDown(await screen.findByTestId(which), { key: "ArrowRight" });
}

test("a terminal split from a chat pane names the tab, header and content alike", async () => {
	const { created, fetchMock } = stubWorkArea({
		layout: chatLayout,
		terminals: [liveChat],
	});
	const { store } = renderArea();
	await waitFor(() =>
		expect(screen.getByTestId("tab-tab1").textContent).toContain("Claude Code (GUI)"),
	);
	await waitFor(() =>
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(
			"/me/settings",
		),
	);

	await openSplit(ONE, "split-right");
	fireEvent.click(await screen.findByTestId("split-right-terminal"));

	await waitFor(() =>
		expect(screen.getByTestId(`terminal-leaf-${created.id}`)).toBeTruthy(),
	);
	// The keyboard is in the new shell, so the tab names it, as its header does.
	expect(store.getState().focusedPaneId).toBe(created.id);
	expect(screen.getByTestId("tab-tab1").textContent).toContain("zsh");
	expect(screen.getByTestId("tab-tab1").textContent).not.toContain("Claude Code");
	expect(
		screen.getByTestId(`terminal-leaf-${created.id}`).getAttribute("aria-label"),
	).toContain("zsh");
});

test("Split down offers every launcher and Claude Code (GUI) splits in a chat", async () => {
	const { fetchMock } = stubWorkArea({ layout: chatLayout, terminals: [liveChat] });
	const { store } = renderArea();
	await waitFor(() =>
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(
			"/me/settings",
		),
	);
	await flushCloseFocus();

	await openSplit(ONE, "split-down");
	expect(await screen.findByTestId("split-down-terminal")).toBeTruthy();
	expect(screen.getByTestId("split-down-claude")).toBeTruthy();
	expect(screen.getByTestId("split-down-codex")).toBeTruthy();
	// A preview is always a whole tab, so a split does not offer one.
	expect(screen.queryByTestId("split-down-preview")).toBeNull();
	fireEvent.click(screen.getByTestId("split-down-claude-gui"));

	const post = () =>
		fetchMock.mock.calls.find(
			(call) =>
				String(call[0]).includes("/terminals") &&
				(call[1] as RequestInit | undefined)?.method === "POST",
		);
	await waitFor(() => expect(post()).toBeDefined());
	expect(JSON.parse(String((post()?.[1] as RequestInit | undefined)?.body))).toEqual({
		projectId: PROJECT,
		kind: "chat",
		agent: "claude",
	});
	await waitFor(() =>
		expect(store.getState().layout.tabs[0]?.root).toMatchObject({
			type: "split",
			direction: "column",
		}),
	);
});

test("Traditional splits offer only a terminal", async () => {
	const { fetchMock } = stubWorkArea({
		layout: chatLayout,
		terminals: [terminal(ONE, "zsh")],
		profile: "traditional",
	});
	renderArea();
	await waitFor(() =>
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toContain(
			"/me/settings",
		),
	);
	await flushCloseFocus();

	await openSplit(ONE, "split-right");
	expect(await screen.findByTestId("split-right-terminal")).toBeTruthy();
	expect(screen.queryByTestId("split-right-claude")).toBeNull();
	expect(screen.queryByTestId("split-right-claude-gui")).toBeNull();
	expect(screen.queryByTestId("split-right-codex")).toBeNull();
});

const twoTabs = {
	tabs: [
		{ id: "tab1", root: { type: "leaf", terminalId: ONE } },
		{ id: "tab2", root: { type: "leaf", terminalId: TWO } },
	],
};

test("a tab the URL names is selected, then the route is told to clear it (SPEC.md §8.2)", async () => {
	revealed.length = 0;
	stubWorkArea({
		layout: twoTabs,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "chat", null, "chat")],
	});
	const done = vi.fn();
	const { store } = renderArea({
		selectTerminalId: TWO,
		revealToolId: "toolu_1",
		onSelectedFromUrl: done,
	});

	await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
	expect(store.getState().activeTabId).toBe("tab2");
	expect(store.getState().focusedPaneId).toBe(TWO);
	// A chat is asked to show the subagent's tool row.
	expect(revealed).toEqual([[TWO, "toolu_1"]]);
});

test("a terminal tab has no tool rows to show, and an unknown tab changes nothing", async () => {
	revealed.length = 0;
	stubWorkArea({
		layout: twoTabs,
		terminals: [terminal(ONE, "zsh"), terminal(TWO, "npm")],
	});
	const done = vi.fn();
	const first = renderArea({
		selectTerminalId: TWO,
		revealToolId: "toolu_1",
		onSelectedFromUrl: done,
	});
	await waitFor(() => expect(done).toHaveBeenCalledTimes(1));
	expect(first.store.getState().activeTabId).toBe("tab2");
	expect(revealed).toEqual([]);
	cleanup();
	// The tab on screen is remembered in the browser; start from none.
	localStorage.clear();

	const again = vi.fn();
	const second = renderArea({
		selectTerminalId: "99999999-9999-4999-8999-999999999999",
		onSelectedFromUrl: again,
	});
	await waitFor(() => expect(again).toHaveBeenCalledTimes(1));
	expect(second.store.getState().activeTabId).toBe("tab1");
});

test("a chat tab is labelled with its conversation title once it has one; a terminal tab never is", () => {
	const titles = new Map([[ONE, "Fix the login redirect"]]);
	expect(terminalTabText(liveChat, "Claude Code (GUI)", titles)).toEqual({
		label: "Fix the login redirect",
		title: "Claude Code (GUI): Fix the login redirect",
	});
	expect(terminalTabText(liveChat, "Claude Code (GUI)", new Map())).toEqual({
		label: "Claude Code (GUI)",
	});
	const tui = { ...liveChat, kind: "terminal" as const };
	expect(terminalTabText(tui, "Claude Code (TUI)", titles)).toEqual({
		label: "Claude Code (TUI)",
	});
	expect(terminalTabText(undefined, null, titles)).toEqual({ label: "Terminal" });
});
