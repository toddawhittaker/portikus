import { ToastProvider } from "@portikus/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { createQueryClient } from "../api/queryClient.js";
import { createLayoutStore, LayoutStoreContext } from "../layout/store.js";
import { json, project, stubFetch, WORKSPACE } from "../test-utils.js";
import { FileTreePane } from "./FileTree.js";
import { fileKeys } from "./queries.js";
import { useFileViewStore } from "./store.js";
import { TREE_DRAG_TYPE } from "./useTreeDragAndDrop.js";

const PROJECT = project();

function entry(name: string, type: "file" | "dir" = "file") {
	return { name, type, size: 0, mtimeMs: 0 };
}

const ROOT = {
	entries: [
		entry("src", "dir"),
		entry("README.md"),
		entry(".env"),
		entry("node_modules", "dir"),
	],
	truncated: false,
};

const SRC = { entries: [entry("app.ts")], truncated: false };

/** An empty repository, so the tests do not run with a failed Git query. */
const NO_CHANGES = {
	repo: true,
	branch: "main",
	detached: false,
	upstream: "origin/main",
	ahead: 0,
	behind: 0,
	conflicts: 0,
	entries: [] as unknown[],
	ignored: [] as string[],
	truncated: false,
};

/** What the stubbed API answers for Git status; a test may replace it. */
let gitStatus: typeof NO_CHANGES = NO_CHANGES;

function renderPane(store = createLayoutStore(), client = createQueryClient()) {
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<LayoutStoreContext.Provider value={store}>
					<FileTreePane
						workspaceId={WORKSPACE.id}
						project={PROJECT}
						onSearch={() => {}}
					/>
				</LayoutStoreContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return store;
}

beforeEach(() => {
	// The view store outlives a test, so each one starts from a closed tree.
	useFileViewStore.setState({ byProject: {} });
	gitStatus = NO_CHANGES;
	stubFetch((url, init) => {
		if (init?.method === "DELETE") return json(204, null);
		if (url.includes("/terminals")) return json(200, { terminals: [] });
		if (url.includes("/git/status")) return json(200, gitStatus);
		if (url.includes("check=1")) return new Response(null, { status: 204 });
		if (url.includes("/tree?path=src")) return json(200, SRC);
		if (url.includes("/tree?path=")) return json(200, ROOT);
		throw new Error(`unexpected request: ${url}`);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("the file tree", () => {
	/** SPEC.md §11.3: hidden and generated names are shown by default. */
	it("shows generated and dotted names until Show hidden is turned off", async () => {
		renderPane();

		expect(await screen.findByText("README.md")).toBeDefined();
		expect(screen.getByText("src")).toBeDefined();
		expect(screen.getByText(".env")).toBeDefined();
		expect(screen.getByText("node_modules")).toBeDefined();

		fireEvent.keyDown(screen.getByTestId("files-more"), { key: "Enter" });
		fireEvent.click(await screen.findByText("Show hidden and generated files"));

		await waitFor(() => expect(screen.queryByText(".env")).toBeNull());
		expect(screen.queryByText("node_modules")).toBeNull();
	});

	/** SPEC.md §11.2: a directory is fetched when it is expanded. */
	it("fetches a directory's contents when it is expanded", async () => {
		renderPane();
		expect(await screen.findByText("src")).toBeDefined();
		expect(screen.queryByText("app.ts")).toBeNull();

		fireEvent.click(screen.getByText("src"));

		expect(await screen.findByText("app.ts")).toBeDefined();
	});

	/** SPEC.md §12.1: a changed file carries its state on its row. */
	it("marks a modified file with its letter", async () => {
		gitStatus = {
			...NO_CHANGES,
			entries: [{ path: "README.md", x: ".", y: "M", unmerged: false }],
		};
		renderPane();

		const row = await screen.findByTestId("file-row-README.md");
		await waitFor(() => expect(row.getAttribute("data-git")).toBe("modified"));
		expect(row.textContent).toContain("M");
	});

	it("opens a row's actions menu on right-click", async () => {
		renderPane();
		const name = await screen.findByText("README.md");
		fireEvent.contextMenu(name);
		expect(
			await screen.findByRole("menu", { name: "Actions for README.md" }),
		).toBeTruthy();
	});

	/** SPEC.md §8.3: a file opens as a tab in the work area. */
	it("opens a clicked file as a tab", async () => {
		const store = renderPane();
		fireEvent.click(await screen.findByText("README.md"));

		await waitFor(() =>
			expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual([
				"file:README.md",
			]),
		);
	});

	it("opens another file on a strip that is already full", async () => {
		const store = createLayoutStore();
		store.getState().load({
			tabs: Array.from({ length: 16 }, (_item, index) => ({
				id: `file:full-${index}.txt`,
				root: { type: "file" as const, path: `full-${index}.txt` },
			})),
		});
		renderPane(store);

		fireEvent.click(await screen.findByText("README.md"));

		await waitFor(() => expect(store.getState().layout.tabs).toHaveLength(17));
		expect(document.querySelectorAll(".pk-toast")).toHaveLength(0);
	});

	/** SPEC.md §11.2: the tree is usable from the keyboard alone. */
	it("moves, expands and opens from the keyboard", async () => {
		const store = renderPane();
		const first = await screen.findByTestId("file-row-src");

		first.focus();
		fireEvent.keyDown(first, { key: "ArrowRight" });
		expect(await screen.findByTestId("file-row-src/app.ts")).toBeDefined();

		fireEvent.keyDown(first, { key: "ArrowDown" });
		expect(document.activeElement).toBe(screen.getByTestId("file-row-src/app.ts"));

		fireEvent.keyDown(screen.getByTestId("file-row-src/app.ts"), { key: "Enter" });
		await waitFor(() =>
			expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual([
				"file:src/app.ts",
			]),
		);

		fireEvent.keyDown(first, { key: "ArrowLeft" });
		await waitFor(() => expect(screen.queryByTestId("file-row-src/app.ts")).toBeNull());
	});

	/** SPEC.md §25.8 and the APG tree view: Home, End and type-ahead. */
	it("jumps with Home, End and typed letters, selecting where it lands", async () => {
		renderPane();
		const tree = await screen.findByTestId("file-tree");
		const first = await screen.findByTestId("file-row-src");
		expect(tree.getAttribute("aria-multiselectable")).toBe("true");

		first.focus();
		fireEvent.keyDown(first, { key: "End" });
		const last = screen.getByTestId("file-row-node_modules");
		expect(document.activeElement).toBe(last);
		expect(last.getAttribute("aria-selected")).toBe("true");
		expect(first.getAttribute("aria-selected")).toBe("false");

		fireEvent.keyDown(last, { key: "Home" });
		expect(document.activeElement).toBe(first);

		fireEvent.keyDown(first, { key: "r" });
		expect(document.activeElement).toBe(screen.getByTestId("file-row-README.md"));
	});

	/** The row the keyboard lands on is painted, but not announced as selected. */
	it("marks the focused row as current until something is selected", async () => {
		renderPane();
		// Painted only while the tree has focus (files.css), checked in e2e.
		const first = await screen.findByTestId("file-row-src");
		first.focus();
		await waitFor(() => expect(first.getAttribute("data-current")).toBe("true"));
		expect(first.getAttribute("aria-selected")).toBe("false");

		fireEvent.keyDown(first, { key: "ArrowDown" });
		const readme = screen.getByTestId("file-row-README.md");
		expect(readme.getAttribute("aria-selected")).toBe("true");
		expect(readme.getAttribute("data-current")).toBeNull();
	});

	/** SPEC.md §25.8: the tree stays one Tab stop when its focused row is deleted elsewhere. */
	it("moves the Tab stop when the focused row disappears from a refetch", async () => {
		const client = createQueryClient();
		renderPane(createLayoutStore(), client);
		const folder = await screen.findByTestId("file-row-src");
		folder.focus();
		fireEvent.keyDown(folder, { key: "ArrowRight" });
		const file = await screen.findByTestId("file-row-src/app.ts");
		fireEvent.keyDown(folder, { key: "ArrowDown" });
		await waitFor(() => expect(file.getAttribute("tabindex")).toBe("0"));

		// A live file event refetches only the folder the file was in.
		const before = SRC.entries;
		SRC.entries = [];
		onTestFinished(() => {
			SRC.entries = before;
		});
		await client.invalidateQueries({
			queryKey: fileKeys.tree(WORKSPACE.id, PROJECT.id, "src"),
		});

		await waitFor(() => expect(screen.queryByTestId("file-row-src/app.ts")).toBeNull());
		await waitFor(() =>
			expect(
				screen
					.getAllByRole("treeitem")
					.filter((r) => r.getAttribute("tabindex") === "0"),
			).toHaveLength(1),
		);
	});

	/** SPEC.md §25.8: a removed row hands the keyboard focus to its neighbour, not the page. */
	it("moves the focus to the next row when the focused row is removed", async () => {
		const client = createQueryClient();
		renderPane(createLayoutStore(), client);
		const readme = await screen.findByTestId("file-row-README.md");
		readme.focus();
		await waitFor(() => expect(readme.getAttribute("tabindex")).toBe("0"));

		const before = ROOT.entries;
		ROOT.entries = before.filter((item) => item.name !== "README.md");
		onTestFinished(() => {
			ROOT.entries = before;
		});
		await client.invalidateQueries({
			queryKey: fileKeys.tree(WORKSPACE.id, PROJECT.id, ""),
		});

		await waitFor(() => expect(screen.queryByTestId("file-row-README.md")).toBeNull());
		const env = screen.getByTestId("file-row-.env");
		await waitFor(() => expect(document.activeElement).toBe(env));
		expect(env.getAttribute("tabindex")).toBe("0");
	});

	/** Focus that is elsewhere stays there; only the Tab stop moves. */
	it("moves only the Tab stop when the tree did not have the focus", async () => {
		const client = createQueryClient();
		renderPane(createLayoutStore(), client);
		const modules = await screen.findByTestId("file-row-node_modules");
		modules.focus();
		const button = screen.getByTestId("files-more");
		button.focus();

		const before = ROOT.entries;
		ROOT.entries = before.filter((item) => item.name !== "node_modules");
		onTestFinished(() => {
			ROOT.entries = before;
		});
		await client.invalidateQueries({
			queryKey: fileKeys.tree(WORKSPACE.id, PROJECT.id, ""),
		});

		await waitFor(() =>
			expect(screen.queryByTestId("file-row-node_modules")).toBeNull(),
		);
		// The last row is gone, so the row above it takes the Tab stop.
		const env = screen.getByTestId("file-row-.env");
		await waitFor(() => expect(env.getAttribute("tabindex")).toBe("0"));
		expect(document.activeElement).toBe(button);
	});

	/** Shift+Arrow and Ctrl+Space build a selection, like Shift- and Ctrl-click. */
	it("builds a selection from the keyboard", async () => {
		renderPane();
		const first = await screen.findByTestId("file-row-src");
		first.focus();
		fireEvent.keyDown(first, { key: "ArrowDown" });
		const readme = screen.getByTestId("file-row-README.md");
		fireEvent.keyDown(readme, { key: "ArrowDown", shiftKey: true });
		const env = screen.getByTestId("file-row-.env");
		expect(document.activeElement).toBe(env);
		expect(readme.getAttribute("aria-selected")).toBe("true");
		expect(env.getAttribute("aria-selected")).toBe("true");

		// Ctrl+Arrow moves without changing the selection, Ctrl+Space adds the row.
		fireEvent.keyDown(env, { key: "ArrowDown", ctrlKey: true });
		const modules = screen.getByTestId("file-row-node_modules");
		expect(modules.getAttribute("aria-selected")).toBe("false");
		fireEvent.keyDown(modules, { key: " ", ctrlKey: true });
		expect(modules.getAttribute("aria-selected")).toBe("true");
		expect(readme.getAttribute("aria-selected")).toBe("true");
		// Toggling it again takes it out, and opens nothing.
		fireEvent.keyDown(modules, { key: " ", ctrlKey: true });
		expect(modules.getAttribute("aria-selected")).toBe("false");
		expect(screen.queryByTestId("file-row-node_modules/x")).toBeNull();
	});

	/** A dialog's aria-hidden must not silence the watch notice (SPEC.md §25.8). */
	it("keeps the watch notice region live while a dialog is open", async () => {
		renderPane();
		const region = await screen.findByTestId("files-watch-limited-region");
		expect(region.getAttribute("aria-live")).toBe("polite");
	});

	/** SPEC.md §11.2: the rest of a long directory is one click away. */
	it("shows the rest of a long listing when Show more is pressed", async () => {
		const urls: string[] = [];
		stubFetch((url) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			urls.push(url);
			if (url.includes("after=")) {
				return json(200, { entries: [entry("b.txt")], truncated: false });
			}
			return json(200, { entries: [entry("a.txt")], truncated: true, next: "f/a.txt" });
		});
		renderPane();

		expect((await screen.findByTestId("file-tree-truncated")).textContent).toContain(
			"1 entry shown",
		);
		expect(screen.queryByText("b.txt")).toBeNull();
		fireEvent.click(screen.getByTestId("file-tree-show-more"));

		expect(await screen.findByText("b.txt")).toBeDefined();
		expect(screen.getByText("a.txt")).toBeDefined();
		expect(screen.queryByTestId("file-tree-truncated")).toBeNull();
		expect(urls.at(-1)).toContain("after=f%2Fa.txt");
	});

	/** SPEC.md §25.8: Show more is a tree row the keyboard reaches and keeps focus on. */
	it("loads more from the keyboard, focuses the first new row and says so", async () => {
		stubFetch((url) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("after=")) {
				return json(200, {
					entries: [entry(".hidden"), entry("b.txt"), entry("c.txt")],
					truncated: true,
					next: "f/c.txt",
				});
			}
			return json(200, {
				entries: [entry(".env"), entry("a.txt")],
				truncated: true,
				next: "f/a.txt",
			});
		});
		useFileViewStore.setState({
			byProject: { [PROJECT.id]: { expanded: [], showHidden: false } },
		});
		renderPane();

		const more = await screen.findByTestId("file-tree-show-more");
		expect(more.getAttribute("role")).toBe("treeitem");
		// Hidden entries are not counted.
		expect(more.textContent).toContain("1 entry shown");
		const first = await screen.findByTestId("file-row-a.txt");
		first.focus();
		fireEvent.keyDown(first, { key: "ArrowDown" });
		expect(document.activeElement).toBe(more);
		fireEvent.keyDown(more, { key: "Enter" });

		const next = await screen.findByTestId("file-row-b.txt");
		await waitFor(() => expect(document.activeElement).toBe(next));
		expect((await screen.findByTestId("files-announcement")).textContent).toBe(
			"Loaded 2 more entries",
		);
		expect(screen.getByTestId("file-row-a.txt").getAttribute("aria-selected")).toBe(
			"false",
		);
	});

	/** SPEC.md §11.2: a deleted file leaves no tab behind. */
	it("closes the tab of a file it deletes", async () => {
		const store = renderPane();
		fireEvent.click(await screen.findByText("src"));
		fireEvent.click(await screen.findByText("app.ts"));
		await waitFor(() =>
			expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual([
				"file:src/app.ts",
			]),
		);

		fireEvent.keyDown(screen.getByTestId("file-menu-src"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-delete"));
		fireEvent.click(await screen.findByTestId("dialog-confirm"));

		await waitFor(() => expect(store.getState().layout.tabs).toEqual([]));
		// The deleted directory is closed again, so nothing stale is drawn.
		expect(useFileViewStore.getState().byProject[PROJECT.id]?.expanded).toEqual([]);
	});

	/** SPEC.md §11.3: a project whose files are all hidden says so. */
	it("says when everything in the project is hidden", async () => {
		stubFetch((url) =>
			url.includes("/git/status")
				? json(200, NO_CHANGES)
				: json(200, { entries: [entry(".env")], truncated: false }),
		);
		renderPane();
		// Hidden files are on by default, so the test turns them off first.
		fireEvent.keyDown(await screen.findByTestId("files-more"), { key: "Enter" });
		fireEvent.click(await screen.findByText("Show hidden and generated files"));

		expect(
			await screen.findByText(
				"Everything here is hidden. Turn on Show hidden files to see it.",
			),
		).toBeDefined();
	});

	it("offers a retry when the root listing fails", async () => {
		let calls = 0;
		stubFetch(() => {
			calls += 1;
			return calls === 1
				? json(503, { error: { code: "AGENT_UNAVAILABLE", message: "no" } })
				: json(200, ROOT);
		});
		renderPane();

		fireEvent.click(await screen.findByTestId("file-tree-retry"));

		expect(await screen.findByText("README.md")).toBeDefined();
	});

	/** SPEC.md §11.2: the create actions are reachable with no files there. */
	it("creates a file in the project root from the header's more menu", async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		stubFetch((url, init) => {
			calls.push({ url, init });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path="))
				return json(200, { entries: [], truncated: false });
			return json(200, { path: "notes.txt", size: 0, mtimeMs: 0, etag: "1" });
		});
		renderPane();
		expect(await screen.findByText("No files yet")).toBeDefined();

		fireEvent.keyDown(screen.getByTestId("files-more"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("files-more-new-file"));

		expect(await screen.findByText("In the project root.")).toBeDefined();
		fireEvent.change(screen.getByTestId("field-file-name"), {
			target: { value: "notes.txt" },
		});
		fireEvent.click(screen.getByTestId("dialog-confirm"));

		await waitFor(() =>
			expect(
				calls.some(
					(call) =>
						call.init?.method === "PUT" && call.url.includes("file?path=notes.txt"),
				),
			).toBe(true),
		);
	});

	/** SPEC.md §11.2: a new folder too, from the same menu. */
	it("offers New folder in the header's more menu", async () => {
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("files-more"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("files-more-new-folder"));

		expect(await screen.findByText("New folder")).toBeDefined();
		expect(screen.getByText("In the project root.")).toBeDefined();
	});

	/** An empty project offers the first file on the pane itself. */
	it("offers New file on the empty state", async () => {
		stubFetch((url) => {
			if (url.includes("/git/status")) return json(200, gitStatus);
			return json(200, { entries: [], truncated: false });
		});
		renderPane();

		fireEvent.click(await screen.findByTestId("files-empty-new-file"));

		expect(await screen.findByText("In the project root.")).toBeDefined();
	});

	/** The icon says what kind of file the row holds. */
	it("draws a different icon for a markdown file and a TypeScript file", async () => {
		renderPane();
		fireEvent.click(await screen.findByText("src"));
		await screen.findByText("app.ts");

		const md = screen
			.getByTestId("file-row-README.md")
			.querySelector("[data-icon^=file]");
		const ts = screen
			.getByTestId("file-row-src/app.ts")
			.querySelector("[data-icon^=file]");
		expect(md?.getAttribute("data-icon")).toBe("file-markdown");
		expect(ts?.getAttribute("data-icon")).toBe("file-typescript");
	});

	/** SPEC.md §11.2: Ctrl-click selects more than one row. */
	it("deletes every selected row after one confirmation", async () => {
		const deleted: string[] = [];
		stubFetch((url, init) => {
			if (init?.method === "DELETE") {
				deleted.push(url);
				return json(204, null);
			}
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();

		fireEvent.click(await screen.findByText("README.md"));
		fireEvent.click(screen.getByText("src"), { ctrlKey: true });
		await waitFor(() =>
			expect(screen.getByTestId("file-row-src").getAttribute("data-selected")).toBe(
				"true",
			),
		);

		fireEvent.keyDown(screen.getByTestId("file-menu-README.md"), { key: "Enter" });
		fireEvent.click(await screen.findByText("Delete 2 items…"));

		const dialog = await screen.findByTestId("dialog-delete-file");
		expect(dialog.textContent).toContain("Delete 2 items");
		// The names are listed in the order the rows are drawn.
		expect(dialog.textContent).toContain("src, README.md");
		fireEvent.click(screen.getByTestId("dialog-confirm"));

		await waitFor(() => expect(deleted).toHaveLength(2));
		expect(deleted.some((url) => url.includes("path=README.md"))).toBe(true);
		expect(deleted.some((url) => url.includes("path=src"))).toBe(true);
	});

	/** SPEC.md §11.2: the folder takes its children, so they are not asked for. */
	it("deletes a folder once when a file inside it is selected too", async () => {
		const deleted: string[] = [];
		stubFetch((url, init) => {
			if (init?.method === "DELETE") {
				deleted.push(url);
				return json(204, null);
			}
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();

		// Open src so its child has a row, then select both the folder and it.
		fireEvent.click(await screen.findByText("src"));
		fireEvent.click(await screen.findByText("app.ts"), { ctrlKey: true });
		await waitFor(() =>
			expect(
				screen.getByTestId("file-row-src/app.ts").getAttribute("data-selected"),
			).toBe("true"),
		);

		fireEvent.keyDown(screen.getByTestId("file-menu-src"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-delete"));

		const dialog = await screen.findByTestId("dialog-delete-file");
		expect(dialog.textContent).toContain("Delete src");
		fireEvent.click(screen.getByTestId("dialog-confirm"));

		await waitFor(() => expect(deleted).toHaveLength(1));
		expect(deleted[0]).toContain("path=src");
	});

	/**
	 * SPEC.md §11.2: a delete or move that fails part-way keeps only what is left in
	 * its dialog, so confirming again tries the rest. The stub answers like the agent,
	 * which refuses a path that is already gone.
	 */
	function stubFlakyBatch(method: "DELETE" | "POST", endpoint: string, failAt: number) {
		const requests: string[] = [];
		const gone = new Set<string>();
		let failed = false;
		stubFetch((url, init) => {
			const isBatch =
				method === "DELETE" ? init?.method === "DELETE" : url.endsWith(endpoint);
			if (isBatch) {
				const path =
					method === "DELETE"
						? decodeURIComponent(/path=([^&]*)/.exec(url)?.[1] ?? "")
						: (JSON.parse(String(init?.body)) as { from: string }).from;
				requests.push(path);
				if (gone.has(path)) {
					return json(404, { error: { code: "NOT_FOUND", message: "gone" } });
				}
				if (requests.length === failAt && !failed) {
					failed = true;
					return json(500, { error: { code: "INTERNAL", message: "no" } });
				}
				gone.add(path);
				return json(204, null);
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		return requests;
	}

	/** Select README.md, .env and node_modules, then open the menu on the first. */
	async function selectThreeRows() {
		fireEvent.click(await screen.findByText("README.md"));
		fireEvent.click(screen.getByText(".env"), { ctrlKey: true });
		fireEvent.click(screen.getByText("node_modules"), { ctrlKey: true });
		await waitFor(() =>
			expect(
				screen.getByTestId("file-row-node_modules").getAttribute("data-selected"),
			).toBe("true"),
		);
		fireEvent.keyDown(screen.getByTestId("file-menu-README.md"), { key: "Enter" });
	}

	it("tries only what is left when a multi-file delete fails part-way", async () => {
		const requests = stubFlakyBatch("DELETE", "", 2);
		renderPane();
		await selectThreeRows();
		fireEvent.click(await screen.findByText("Delete 3 items…"));
		fireEvent.click(await screen.findByTestId("dialog-confirm"));

		await waitFor(() => expect(requests).toHaveLength(2));
		// The one that went is no longer in the dialog.
		const dialog = await screen.findByTestId("dialog-delete-file");
		await waitFor(() => expect(dialog.textContent).toContain("Delete 2 items"));
		const [first, second] = requests;
		fireEvent.click(screen.getByTestId("dialog-confirm"));

		await waitFor(() => expect(requests).toHaveLength(4));
		const third = ["README.md", ".env", "node_modules"].find(
			(path) => path !== first && path !== second,
		);
		expect(requests.slice(2)).toEqual([second, third]);
		await waitFor(() => expect(screen.queryByTestId("dialog-delete-file")).toBeNull());
	});

	it("tries only what is left when a multi-file move fails part-way", async () => {
		const requests = stubFlakyBatch("POST", "/move", 2);
		renderPane();
		await selectThreeRows();
		fireEvent.click(await screen.findByText("Move 3 items to…"));
		const dialog = await screen.findByTestId("dialog-move-file");
		fireEvent.click(await within(dialog).findByTestId("move-folder-src"));
		fireEvent.click(within(dialog).getByTestId("dialog-confirm"));

		await waitFor(() => expect(requests).toHaveLength(2));
		await waitFor(() => expect(dialog.textContent).toContain("Move 2 items"));
		const [first, second] = requests;
		fireEvent.click(within(dialog).getByTestId("dialog-confirm"));

		await waitFor(() => expect(requests).toHaveLength(4));
		const third = ["README.md", ".env", "node_modules"].find(
			(path) => path !== first && path !== second,
		);
		expect(requests.slice(2)).toEqual([second, third]);
		await waitFor(() => expect(screen.queryByTestId("dialog-move-file")).toBeNull());
	});

	/** A Ctrl-click changes the selection without opening the file. */
	it("does not open a file that is Ctrl-clicked", async () => {
		const store = renderPane();
		fireEvent.click(await screen.findByText("README.md"), { ctrlKey: true });

		await waitFor(() =>
			expect(
				screen.getByTestId("file-row-README.md").getAttribute("data-selected"),
			).toBe("true"),
		);
		expect(store.getState().layout.tabs).toEqual([]);
	});

	/** Dragging an upload over the pane shows where it will land. */
	it("highlights the whole pane while a file is dragged over the root", async () => {
		renderPane();
		const body = await screen.findByTestId("file-tree-body");
		expect(body.getAttribute("data-upload-root")).toBeNull();

		fireEvent.dragEnter(body, { dataTransfer: { types: ["Files"] } });

		await waitFor(() => expect(body.getAttribute("data-upload-root")).toBe("true"));
		expect(screen.getByTestId("file-tree-root-hint").textContent).toContain(
			"Drop to upload to",
		);

		fireEvent.dragLeave(body);
		await waitFor(() => expect(body.getAttribute("data-upload-root")).toBeNull());
	});

	/** The empty area below the tree is a project-root target. */
	it("offers the empty area below the tree as a drop target for the root", async () => {
		renderPane();
		const space = await screen.findByTestId("file-tree-space-drop");

		expect(space.getAttribute("data-drop-dir")).toBe("");
		// The path line under the header stays a target too.
		expect(
			screen.getByTestId("file-tree-root-drop").getAttribute("data-drop-dir"),
		).toBe("");
	});

	/** The root drop target must not flicker over a top-level row. */
	it("keeps the root drop target while the drag crosses a top-level file", async () => {
		renderPane();
		const body = await screen.findByTestId("file-tree-body");
		const row = await screen.findByTestId("file-row-README.md");

		fireEvent.dragEnter(body, { dataTransfer: { types: ["Files"] } });
		await waitFor(() => expect(body.getAttribute("data-upload-root")).toBe("true"));

		// Entering the row and leaving it again, both inside the pane.
		fireEvent.dragEnter(row, { dataTransfer: { types: ["Files"] } });
		fireEvent.dragOver(row, { dataTransfer: { types: ["Files"] } });
		fireEvent.dragLeave(body);

		expect(body.getAttribute("data-upload-root")).toBe("true");
		expect(screen.getByTestId("file-tree-root-hint")).toBeDefined();

		// Leaving the pane altogether still clears it.
		fireEvent.dragLeave(body);
		await waitFor(() => expect(body.getAttribute("data-upload-root")).toBeNull());
	});

	/** An untracked file is marked so the CSS can dim it. */
	it("marks an untracked file's row as untracked", async () => {
		gitStatus = {
			...NO_CHANGES,
			entries: [{ path: "README.md", x: "?", y: "?", unmerged: false }],
		};
		renderPane();

		const row = await screen.findByTestId("file-row-README.md");
		await waitFor(() => expect(row.getAttribute("data-git")).toBe("untracked"));
	});

	/** The name field is ready to type into. */
	it("focuses the name field when the New file dialog opens", async () => {
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("files-more"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("files-more-new-file"));

		const field = await screen.findByTestId("field-file-name");
		await waitFor(() => expect(document.activeElement).toBe(field));
	});

	/** The rename dialog opens with the old name selected, ready to replace. */
	it("focuses and selects the name in the rename dialog", async () => {
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-rename"));

		const field = (await screen.findByTestId("field-file-name")) as HTMLInputElement;
		await waitFor(() => expect(document.activeElement).toBe(field));
		expect(field.selectionStart).toBe(0);
		expect(field.selectionEnd).toBe("README.md".length);
	});

	/**
	 * The row menu hands focus back to its row a task after it closes. When
	 * the menu opened the rename dialog, that late focus must not pull focus
	 * out of the dialog: its focus trap would take it back and select the
	 * field again, so the next key would replace what the student had typed.
	 */
	it("keeps a name typed straight away in the rename dialog", async () => {
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-rename"));
		const field = screen.getByTestId("field-file-name") as HTMLInputElement;
		field.focus();
		fireEvent.change(field, { target: { value: "notes.m" } });
		field.setSelectionRange(7, 7);

		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(document.activeElement).toBe(field);
		expect([field.selectionStart, field.selectionEnd]).toEqual([7, 7]);
	});

	it("keeps a name typed straight away in a rename dialog opened by right-click", async () => {
		renderPane();
		const row = await screen.findByTestId("file-row-README.md");
		row.focus();
		fireEvent.contextMenu(screen.getByText("README.md"));
		await screen.findByRole("menu", { name: "Actions for README.md" });
		fireEvent.click(await screen.findByTestId("row-rename"));
		const field = screen.getByTestId("field-file-name") as HTMLInputElement;
		field.focus();
		fireEvent.change(field, { target: { value: "notes.m" } });
		field.setSelectionRange(7, 7);

		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(document.activeElement).toBe(field);
		expect([field.selectionStart, field.selectionEnd]).toEqual([7, 7]);
	});

	it("downloads a file from its menu after the size check", async () => {
		renderPane();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		onTestFinished(() => click.mockRestore());
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-download-README.md"));

		await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
		const link = click.mock.contexts[0] as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe(
			`/workspaces/${WORKSPACE.id}/projects/${PROJECT.id}/file?path=README.md&download=1`,
		);
		expect(link.download).toBe("README.md");
	});

	/** SPEC.md §11.2: several selected rows come down as one zip. */
	it("downloads a selection as one zip, one path per selected row", async () => {
		const checks: string[] = [];
		stubFetch((url) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("check=1")) {
				checks.push(url);
				return new Response(null, { status: 204 });
			}
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		onTestFinished(() => click.mockRestore());
		fireEvent.click(await screen.findByText("README.md"));
		fireEvent.click(screen.getByText("src"), { ctrlKey: true });
		await waitFor(() =>
			expect(screen.getByTestId("file-row-src").getAttribute("data-selected")).toBe(
				"true",
			),
		);
		fireEvent.keyDown(screen.getByTestId("file-menu-README.md"), { key: "Enter" });
		fireEvent.click(await screen.findByText("Download 2 items as zip"));

		await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
		const link = click.mock.contexts[0] as HTMLAnchorElement;
		const base = `/workspaces/${WORKSPACE.id}/projects/${PROJECT.id}/download`;
		expect(link.getAttribute("href")).toBe(`${base}?path=src&path=README.md`);
		expect(link.download).toBe(`${PROJECT.slug}.zip`);
		expect(checks).toEqual([`${base}?path=src&path=README.md&check=1`]);
	});

	/** SPEC.md §11.2: the menu opens a selection as a pane-edge drop would. */
	it("opens the files in a selection beside the focused pane, skipping folders", async () => {
		stubFetch((url) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		const store = createLayoutStore();
		store
			.getState()
			.load({ tabs: [{ id: "t1", root: { type: "leaf", terminalId: "t1" } }] });
		store.getState().setFocused("t1");
		renderPane(store);
		fireEvent.click(await screen.findByText("README.md"));
		fireEvent.click(screen.getByText("src"), { ctrlKey: true });
		await waitFor(() =>
			expect(screen.getByTestId("file-row-src").getAttribute("data-selected")).toBe(
				"true",
			),
		);
		fireEvent.keyDown(screen.getByTestId("file-menu-README.md"), { key: "Enter" });
		fireEvent.click(await screen.findByRole("menuitem", { name: "Open 1 file" }));

		const tabs = store.getState().layout.tabs;
		expect(tabs.map((tab) => tab.id)).toEqual(["t1"]);
		expect(tabs[0]?.root.type).toBe("split");
		expect(store.getState().focusedPaneId).toBe("file:README.md");
	});

	it("offers no Open item when a selection holds only folders", async () => {
		stubFetch((url) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.click(await screen.findByText("src"));
		fireEvent.click(screen.getByText("node_modules"), { ctrlKey: true });
		await waitFor(() =>
			expect(
				screen.getByTestId("file-row-node_modules").getAttribute("data-selected"),
			).toBe("true"),
		);
		fireEvent.keyDown(screen.getByTestId("file-menu-src"), { key: "Enter" });
		expect(await screen.findByText("Download 2 items as zip")).toBeDefined();
		expect(screen.queryByTestId("row-open-selection")).toBeNull();
	});

	it("says a selection over the size cap is too big, and what to do", async () => {
		stubFetch((url) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("check=1")) {
				return json(413, { code: "FILE_TOO_LARGE", message: "too large" });
			}
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.click(await screen.findByText("README.md"));
		fireEvent.click(screen.getByText("src"), { ctrlKey: true });
		await waitFor(() =>
			expect(screen.getByTestId("file-row-src").getAttribute("data-selected")).toBe(
				"true",
			),
		);
		fireEvent.keyDown(screen.getByTestId("file-menu-README.md"), { key: "Enter" });
		fireEvent.click(await screen.findByText("Download 2 items as zip"));

		expect(await screen.findByText("Downloads are limited to 1 GB")).toBeDefined();
		expect(screen.getByText(/Select fewer items/)).toBeDefined();
	});

	/** SPEC.md §11.2: a file moved from the tree keeps its open tab. */
	it("keeps a moved file's tab open at its new path", async () => {
		stubFetch((url) => {
			if (url.endsWith("/move")) return json(204, null);
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		const store = renderPane();
		fireEvent.click(await screen.findByText("README.md"));
		await waitFor(() =>
			expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual([
				"file:README.md",
			]),
		);
		fireEvent.keyDown(screen.getByTestId("file-menu-README.md"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-move"));
		const dialog = await screen.findByTestId("dialog-move-file");
		fireEvent.click(await within(dialog).findByTestId("move-folder-src"));
		fireEvent.click(within(dialog).getByTestId("dialog-confirm"));

		await waitFor(() =>
			expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual([
				"file:src/README.md",
			]),
		);
		expect(store.getState().activeTabId).toBe("file:src/README.md");
	});

	/** "Extract here" is offered on a zip, and only on a zip. */
	function stubZipTree(
		extract: () => Response | Promise<Response>,
		progress = { done: 0, total: 0 },
	) {
		const calls: string[] = [];
		stubFetch((url, init) => {
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.endsWith("/extract/progress")) return json(200, progress);
			if (url.endsWith("/extract")) {
				calls.push(String(init?.body));
				return extract();
			}
			if (url.includes("/tree?path=starter")) return json(200, SRC);
			if (url.includes("/tree?path=")) {
				return json(200, { ...ROOT, entries: [...ROOT.entries, entry("starter.zip")] });
			}
			throw new Error(`unexpected request: ${url}`);
		});
		return calls;
	}

	it("extracts a zip from its menu and says where it went", async () => {
		const calls = stubZipTree(() => json(201, { path: "starter" }));
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		expect(screen.queryByText("Extract here")).toBeNull();
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

		fireEvent.keyDown(await screen.findByTestId("file-menu-starter.zip"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-extract-starter.zip"));

		expect(await screen.findByText("Extracted starter.zip into starter")).toBeDefined();
		// The progress toast gives way to the result rather than overlapping it.
		expect(screen.queryByText("Extracting starter.zip…")).toBeNull();
		expect(calls).toEqual([JSON.stringify({ path: "starter.zip" })]);
	});

	/** SPEC.md §11.2, §25.8: the bar's figure stays out of the toast's live region. */
	it("shows how far a running extraction has got on a bar", async () => {
		let answer: (response: Response) => void = () => {};
		stubZipTree(
			() =>
				new Promise<Response>((resolve) => {
					answer = resolve;
				}),
			{ done: 3, total: 10 },
		);
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-starter.zip"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-extract-starter.zip"));

		const bar = await screen.findByRole("progressbar", { name: "Extraction progress" });
		await waitFor(() =>
			expect(bar.getAttribute("aria-valuetext")).toBe("3 of 10 items"),
		);
		expect(bar.getAttribute("value")).toBe("3");
		expect(bar.getAttribute("max")).toBe("10");
		expect(bar.closest("[aria-live]")?.getAttribute("aria-live")).toBe("off");

		answer(json(201, { path: "starter" }));
		expect(await screen.findByText("Extracted starter.zip into starter")).toBeDefined();
		expect(screen.queryByRole("progressbar")).toBeNull();
	});

	it("explains a zip that was refused", async () => {
		stubZipTree(() =>
			json(422, { code: "ARCHIVE_INVALID", message: "the zip holds an unsafe path" }),
		);
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-starter.zip"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-extract-starter.zip"));

		expect(await screen.findByText("starter.zip was not extracted")).toBeDefined();
		expect(screen.getByText(/would land outside its folder/)).toBeDefined();
		expect(screen.queryByText("Extracting starter.zip…")).toBeNull();
	});

	/** Show hidden is a menu item, so the keyboard can reach it. */
	it("toggles Show hidden from the keyboard as a menu checkbox", async () => {
		renderPane();
		expect(await screen.findByText(".env")).toBeDefined();
		fireEvent.keyDown(screen.getByTestId("files-more"), { key: "Enter" });

		const item = await screen.findByRole("menuitemcheckbox", {
			name: "Show hidden and generated files",
		});
		expect(item.getAttribute("aria-checked")).toBe("true");
		fireEvent.keyDown(item, { key: "Enter" });

		await waitFor(() => expect(screen.queryByText(".env")).toBeNull());
	});

	/** The Git state is part of what a screen reader hears. */
	it("puts the Git state, ignored and contains-changes into the row's text", async () => {
		gitStatus = {
			...NO_CHANGES,
			entries: [
				{ path: "README.md", x: ".", y: "M", unmerged: false },
				{ path: "src/app.ts", x: "?", y: "?", unmerged: false },
			],
			ignored: ["node_modules/"],
		};
		renderPane();

		const readme = await screen.findByTestId("file-row-README.md");
		await waitFor(() => expect(readme.textContent).toContain("Modified"));
		// A folder holding only a new file says so, not "modified".
		expect(screen.getByTestId("file-row-src").textContent).toContain(
			"Contains new files",
		);
		const ignored = screen.getByTestId("file-row-node_modules");
		expect(ignored.textContent).toContain("ignored");
		expect(ignored.getAttribute("data-ignored")).toBe("true");
	});

	/** One Tab leaves the tree, so row buttons are not tab stops. */
	it("keeps the row action buttons out of the Tab order", async () => {
		renderPane();
		await screen.findByTestId("file-row-README.md");

		expect(screen.getByTestId("file-menu-README.md").getAttribute("tabindex")).toBe(
			"-1",
		);
		expect(screen.getByTestId("file-menu-src").getAttribute("tabindex")).toBe("-1");
	});

	/** Shift+F10 and the Menu key open the focused row's menu. */
	it.each([
		{ key: "F10", shiftKey: true },
		{ key: "ContextMenu", shiftKey: false },
	])("opens the row menu from the focused row on $key", async (press) => {
		renderPane();
		const row = await screen.findByTestId("file-row-README.md");
		row.focus();

		fireEvent.keyDown(row, press);

		expect(
			await screen.findByRole("menu", { name: "Actions for README.md" }),
		).toBeDefined();
		expect(screen.getByTestId("row-rename")).toBeDefined();
	});

	/**
	 * A dialog opened from the row menu returns focus to the menu's
	 * button, which is not a Tab stop, so the button hands it to its row.
	 */
	it("hands focus given to a row's menu button on to the row", async () => {
		renderPane();
		const row = await screen.findByTestId("file-row-README.md");

		screen.getByTestId("file-menu-README.md").focus();

		expect(document.activeElement).toBe(row);
	});

	it("tells a screen reader how to open the row menu", async () => {
		renderPane();
		const tree = await screen.findByTestId("file-tree");
		const id = tree.getAttribute("aria-describedby") ?? "";

		expect(document.getElementById(id)?.textContent).toContain("Shift+F10");
	});

	/** A file moves into a folder without a drag. */
	it("moves a file into a folder picked in the Move to dialog", async () => {
		const moves: unknown[] = [];
		stubFetch((url, init) => {
			if (url.endsWith("/move")) {
				moves.push(JSON.parse(String(init?.body)));
				return json(204, null);
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-move"));

		const dialog = await screen.findByTestId("dialog-move-file");
		// Where it already is is not a place to move it to.
		const confirm = within(dialog).getByTestId("dialog-confirm") as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		fireEvent.click(await within(dialog).findByTestId("move-folder-src"));
		expect(within(dialog).getByTestId("move-destination").textContent).toContain("src");
		fireEvent.click(within(dialog).getByTestId("dialog-confirm"));

		await waitFor(() =>
			expect(moves).toEqual([{ from: "README.md", to: "src/README.md" }]),
		);
	});

	/** SPEC.md §11.2: a row dragged onto a folder moves there, with the browser's own drag. */
	it("moves a row dragged onto a folder, and refuses its own folder", async () => {
		const moves: unknown[] = [];
		stubFetch((url, init) => {
			if (url.endsWith("/move")) {
				moves.push(JSON.parse(String(init?.body)));
				return json(204, null);
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		const readme = await screen.findByTestId("file-row-README.md");
		const source = readme.querySelector(".pk-tree-row") as HTMLElement;
		const folder = screen.getByTestId("file-row-src").querySelector(".pk-tree-row");
		const carried = new Map<string, string>();
		const dataTransfer = {
			types: [TREE_DRAG_TYPE],
			files: [],
			setData: (type: string, value: string) => carried.set(type, value),
			effectAllowed: "",
			dropEffect: "",
		};

		expect(source.getAttribute("draggable")).toBe("true");
		fireEvent.dragStart(source, { dataTransfer });
		expect(carried.get(TREE_DRAG_TYPE)).toBe("README.md");
		expect(source.getAttribute("data-dragging")).toBe("true");

		// Over its own folder, the project root, nothing lights up.
		expect(
			fireEvent.dragEnter(screen.getByTestId("file-tree-space-drop"), { dataTransfer }),
		).toBe(true);
		expect(
			screen.getByTestId("file-tree-space-drop").getAttribute("data-drop-over"),
		).toBeNull();

		// The first event over a newly drawn row is a dragenter; left
		// uncancelled, the browser would refuse the drop.
		expect(fireEvent.dragEnter(folder as Element, { dataTransfer })).toBe(false);
		fireEvent.dragOver(folder as Element, { dataTransfer });
		expect(folder?.className).toContain("is-drop-target");
		fireEvent.drop(folder as Element, { dataTransfer });
		fireEvent.dragEnd(source, { dataTransfer });

		await waitFor(() =>
			expect(moves).toEqual([{ from: "README.md", to: "src/README.md" }]),
		);
		expect(folder?.className).not.toContain("is-drop-target");
		expect(source.getAttribute("data-dragging")).toBeNull();
	});

	/** Selects README.md and src/app.ts, and returns a drag that records its drag image. */
	async function selectTwoForDrag(moves: unknown[]) {
		stubFetch((url, init) => {
			if (url.endsWith("/move")) {
				moves.push(JSON.parse(String(init?.body)));
				return json(204, null);
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=src")) return json(200, SRC);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.click(await screen.findByText("src"));
		fireEvent.click(screen.getByText("README.md"));
		fireEvent.click(await screen.findByText("app.ts"), { ctrlKey: true });
		await waitFor(() =>
			expect(
				screen.getByTestId("file-row-src/app.ts").getAttribute("data-selected"),
			).toBe("true"),
		);
		const images: (string | null)[] = [];
		const dataTransfer = {
			types: [TREE_DRAG_TYPE],
			files: [],
			setData: () => {},
			setDragImage: (element: Element) => images.push(element.textContent),
			effectAllowed: "",
			dropEffect: "",
		};
		return { dataTransfer, images };
	}

	function dragOnto(path: string, folderPath: string, dataTransfer: object) {
		const source = screen
			.getByTestId(`file-row-${path}`)
			.querySelector(".pk-tree-row") as HTMLElement;
		const folder = screen
			.getByTestId(`file-row-${folderPath}`)
			.querySelector(".pk-tree-row") as HTMLElement;
		fireEvent.dragStart(source, { dataTransfer });
		fireEvent.dragOver(folder, { dataTransfer });
		fireEvent.drop(folder, { dataTransfer });
		fireEvent.dragEnd(source, { dataTransfer });
	}

	/** SPEC.md §11.2: a drag from a selected row carries the selection, in tree order. */
	it("moves every selected row when the drag starts on one of them", async () => {
		const moves: unknown[] = [];
		const { dataTransfer, images } = await selectTwoForDrag(moves);
		dragOnto("README.md", "node_modules", dataTransfer);
		expect(images).toEqual(["2 items"]);
		await waitFor(() =>
			expect(moves).toEqual([
				{ from: "src/app.ts", to: "node_modules/app.ts" },
				{ from: "README.md", to: "node_modules/README.md" },
			]),
		);
	});

	/** SPEC.md §11.2: a drag from an unselected row carries only that row. */
	it("moves only the row under the pointer when it is not selected", async () => {
		const moves: unknown[] = [];
		const { dataTransfer, images } = await selectTwoForDrag(moves);
		dragOnto("src", "node_modules", dataTransfer);
		expect(images).toEqual([]);
		await waitFor(() =>
			expect(moves).toEqual([{ from: "src", to: "node_modules/src" }]),
		);
	});

	/** SPEC.md §11.2: the Replace toast answers once; choosing it closes it, so it cannot repeat the overwrite. */
	it("closes the Replace toast once it is chosen, so a second click cannot overwrite again", async () => {
		const puts: (string | null)[] = [];
		stubFetch((url, init) => {
			if (init?.method === "PUT") {
				const headers = new Headers(init.headers);
				puts.push(headers.get("if-match"));
				if (headers.get("if-match") === "*") {
					return json(200, { size: 3, mtimeMs: 0 });
				}
				return json(409, {
					code: "FILE_EXISTS",
					message: "that name is already taken",
				});
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		await screen.findByText("README.md");
		fireEvent.change(screen.getByTestId("files-upload-input"), {
			target: { files: [new File(["new"], "README.md")] },
		});

		const replace = await screen.findByTestId("upload-replace");
		fireEvent.click(replace);
		fireEvent.click(replace);

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		expect(puts.filter((condition) => condition === "*")).toHaveLength(1);
	});

	/** SPEC.md §11.2: a rename onto an existing file asks before replacing it. */
	it("asks before a rename replaces a file, then sends the replace flag", async () => {
		const moves: { replace?: boolean }[] = [];
		stubFetch((url, init) => {
			if (url.endsWith("/move")) {
				const body = JSON.parse(String(init?.body));
				moves.push(body);
				if (body.replace) return json(204, null);
				return json(409, {
					code: "FILE_EXISTS",
					message: "that name is already taken",
				});
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-rename"));
		const field = (await screen.findByTestId("field-file-name")) as HTMLInputElement;
		fireEvent.change(field, { target: { value: ".env" } });
		fireEvent.submit(field.closest("form") as HTMLFormElement);

		const confirm = await screen.findByTestId("dialog-replace-file");
		expect(confirm.textContent).toContain("Replace .env?");
		fireEvent.click(within(confirm).getByTestId("dialog-confirm"));

		await waitFor(() =>
			expect(moves).toEqual([
				{ from: "README.md", to: ".env" },
				{ from: "README.md", to: ".env", replace: true },
			]),
		);
	});

	it("does not offer to replace when a folder is renamed onto a taken name", async () => {
		const moves: unknown[] = [];
		stubFetch((url, init) => {
			if (url.endsWith("/move")) {
				moves.push(JSON.parse(String(init?.body)));
				return json(409, {
					code: "FILE_EXISTS",
					message: "that name is already taken",
				});
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-src"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-rename"));
		const field = (await screen.findByTestId("field-file-name")) as HTMLInputElement;
		fireEvent.change(field, { target: { value: "node_modules" } });
		fireEvent.submit(field.closest("form") as HTMLFormElement);

		await waitFor(() => expect(moves).toHaveLength(1));
		expect(screen.queryByTestId("dialog-replace-file")).toBeNull();
	});

	/** SPEC.md §11.2: only a file replaces a file, so a folder in the way is not offered. */
	it("does not offer to replace when a file is renamed onto a folder", async () => {
		const moves: unknown[] = [];
		stubFetch((url, init) => {
			if (url.endsWith("/move")) {
				moves.push(JSON.parse(String(init?.body)));
				return json(409, {
					code: "DIRECTORY_EXISTS",
					message: "a folder has that name",
				});
			}
			if (url.includes("/terminals")) return json(200, { terminals: [] });
			if (url.includes("/git/status")) return json(200, gitStatus);
			if (url.includes("/tree?path=")) return json(200, ROOT);
			throw new Error(`unexpected request: ${url}`);
		});
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-README.md"), {
			key: "Enter",
		});
		fireEvent.click(await screen.findByTestId("row-rename"));
		const field = (await screen.findByTestId("field-file-name")) as HTMLInputElement;
		fireEvent.change(field, { target: { value: "src" } });
		fireEvent.submit(field.closest("form") as HTMLFormElement);

		expect(
			await screen.findByText("Something with that name already exists here"),
		).toBeDefined();
		expect(moves).toHaveLength(1);
		expect(screen.queryByTestId("dialog-replace-file")).toBeNull();
	});

	it("does not offer a folder as a place to move itself", async () => {
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-src"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-move"));

		const dialog = await screen.findByTestId("dialog-move-file");
		await within(dialog).findByTestId("move-folder-node_modules");
		expect(within(dialog).queryByTestId("move-folder-src")).toBeNull();
	});

	/** WCAG 2.5.7: copying a path is the keyboard way to drag a row to a terminal. */
	describe("Copy path", () => {
		function stubEntries(entries: ReturnType<typeof entry>[]) {
			stubFetch((url) => {
				if (url.includes("/terminals")) return json(200, { terminals: [] });
				if (url.includes("/git/status")) return json(200, gitStatus);
				if (url.includes("/tree?path="))
					return json(200, { entries, truncated: false });
				throw new Error(`unexpected request: ${url}`);
			});
		}

		function renderWithProject() {
			const client = createQueryClient();
			client.setQueryData(["projects", WORKSPACE.id, "active"], [PROJECT]);
			renderPane(createLayoutStore(), client);
		}

		function stubClipboard() {
			const writeText = vi.fn().mockResolvedValue(undefined);
			vi.stubGlobal("navigator", { clipboard: { writeText } });
			return writeText;
		}

		it("copies the absolute path of the row", async () => {
			const writeText = stubClipboard();
			renderWithProject();
			const row = await screen.findByTestId("file-row-README.md");
			row.focus();
			fireEvent.keyDown(row, { key: "F10", shiftKey: true });
			fireEvent.click(await screen.findByTestId("row-copy-path"));
			await waitFor(() =>
				expect(writeText).toHaveBeenCalledWith(
					"/home/student/projects/todo-api/README.md",
				),
			);
		});

		it("quotes a path that needs it", async () => {
			const writeText = stubClipboard();
			stubEntries([entry("a b.md")]);
			renderWithProject();
			const row = await screen.findByTestId("file-row-a b.md");
			row.focus();
			fireEvent.keyDown(row, { key: "F10", shiftKey: true });
			fireEvent.click(await screen.findByTestId("row-copy-path"));
			await waitFor(() =>
				expect(writeText).toHaveBeenCalledWith(
					"'/home/student/projects/todo-api/a b.md'",
				),
			);
		});

		it("skips a name with a control character and says so", async () => {
			const writeText = stubClipboard();
			stubEntries([entry("ok.md"), entry("bad\u0007name.md")]);
			renderWithProject();
			const first = await screen.findByTestId("file-row-ok.md");
			const second = await screen.findByTestId("file-row-bad\u0007name.md");
			fireEvent.keyDown(first, { key: " ", ctrlKey: true });
			fireEvent.keyDown(second, { key: " ", ctrlKey: true });
			second.focus();
			fireEvent.keyDown(second, { key: "F10", shiftKey: true });
			fireEvent.click(await screen.findByTestId("row-copy-path"));
			await waitFor(() =>
				expect(writeText).toHaveBeenCalledWith("/home/student/projects/todo-api/ok.md"),
			);
			expect(await screen.findByText("One path cannot be copied")).toBeDefined();
			expect(screen.getByText(/^Rename it without/)).toBeDefined();
		});

		it("says 'them' when several names are refused", async () => {
			stubClipboard();
			stubEntries([entry("bad\u0007one.md"), entry("bad\u0007two.md")]);
			renderWithProject();
			const first = await screen.findByTestId("file-row-bad\u0007one.md");
			const second = await screen.findByTestId("file-row-bad\u0007two.md");
			fireEvent.keyDown(first, { key: " ", ctrlKey: true });
			fireEvent.keyDown(second, { key: " ", ctrlKey: true });
			second.focus();
			fireEvent.keyDown(second, { key: "F10", shiftKey: true });
			fireEvent.click(await screen.findByTestId("row-copy-path"));
			expect(await screen.findByText("2 paths cannot be copied")).toBeDefined();
			expect(screen.getByText(/^Rename them without/)).toBeDefined();
		});
	});
});
