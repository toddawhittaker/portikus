import type { GitStatus, TreeResponse } from "@portikus/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test } from "vitest";
import { fileKeys } from "../files/queries";
import { createLayoutStore, LayoutStoreContext } from "../layout/store";
import { fileTabId } from "../layout/tree";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatFilesProvider, useChatFiles } from "./FileLinks";

afterEach(cleanup);

const tree = (names: string[]): { pages: TreeResponse[]; pageParams: unknown[] } => ({
	pages: [
		{
			entries: names.map((name) => ({ name, type: "file", size: 1, mtimeMs: 1 })),
			truncated: false,
		},
	],
	pageParams: [undefined],
});

const git: GitStatus = {
	repo: true,
	branch: "main",
	detached: false,
	upstream: null,
	ahead: 0,
	behind: 0,
	conflicts: 0,
	entries: [{ path: "src/app.ts", x: ".", y: "M", unmerged: false }],
	ignored: [],
	truncated: false,
};

function Reply({ text }: { text: string }) {
	const files = useChatFiles("w1", "p1", "site");
	return (
		<ChatFilesProvider value={files}>
			<ChatMarkdown text={text} files />
		</ChatFilesProvider>
	);
}

function setup() {
	const client = new QueryClient();
	const layout = createLayoutStore("p1");
	const wrap = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>
			<LayoutStoreContext.Provider value={layout}>
				{children}
			</LayoutStoreContext.Provider>
		</QueryClientProvider>
	);
	return { client, layout, wrap };
}

/** SPEC.md §10.8: what the page has fetched decides, and a link opens where the tree would. */
test("a file the tree lists opens in the editor; a changed one opens its diff", () => {
	const { client, layout, wrap } = setup();
	render(<Reply text="See `index.html`, `src/app.ts` and `src/app.ts:9`." />, {
		wrapper: wrap,
	});
	expect(screen.queryByRole("button")).toBeNull();

	// The tree and Git status arriving later turn the names into links.
	act(() => {
		client.setQueryData(fileKeys.tree("w1", "p1", ""), tree(["index.html"]));
		client.setQueryData(fileKeys.git("w1", "p1", false), git);
	});
	fireEvent.click(screen.getByRole("button", { name: "Open index.html" }));
	expect(layout.getState().pendingView[fileTabId("index.html")]?.mode).toBe("edit");

	fireEvent.click(screen.getByRole("button", { name: "Open src/app.ts" }));
	expect(layout.getState().pendingView[fileTabId("src/app.ts")]?.mode).toBe("diff");

	fireEvent.click(screen.getByRole("button", { name: "Open src/app.ts:9" }));
	expect(layout.getState().pendingView[fileTabId("src/app.ts")]).toMatchObject({
		mode: "edit",
		line: 9,
	});
});

test("another project's files, and a session comparison, are not this project's", () => {
	const { client, wrap } = setup();
	client.setQueryData(fileKeys.tree("w1", "p2", ""), tree(["index.html"]));
	client.setQueryData(["git-status", "w1", "p1", false, "baseline", "abc"], git);
	render(<Reply text="`index.html` and `src/app.ts`" />, { wrapper: wrap });
	expect(screen.queryByRole("button")).toBeNull();
});

test("outside a work area nothing links", () => {
	const client = new QueryClient();
	client.setQueryData(fileKeys.tree("w1", "p1", ""), tree(["index.html"]));
	render(
		<QueryClientProvider client={client}>
			<Reply text="`index.html`" />
		</QueryClientProvider>,
	);
	expect(screen.queryByRole("button")).toBeNull();
});
