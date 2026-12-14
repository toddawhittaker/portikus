import { ToastProvider } from "@portikus/ui";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/queryClient.js";
import { createLayoutStore, LayoutStoreContext } from "../layout/store.js";
import { json, project, stubFetch, WORKSPACE } from "../test-utils.js";
import { FileTreePane } from "./FileTree.js";
import { useFileViewStore } from "./store.js";

const PROJECT = project();

function entry(name: string, type: "file" | "dir" = "file") {
	return { name, type, size: 0, mtimeMs: 0 };
}

const ROOT = {
	entries: [entry("src", "dir"), entry("README.md")],
	truncated: false,
};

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

/** One upload request as the agent would see it. */
interface Put {
	path: string;
	/** True when the request asked to overwrite (If-Match), false for "must not exist". */
	replace: boolean;
}

/** The uploads the stub has received, in arrival order. */
let puts: Put[];

/** Answers an upload; a test replaces it to refuse or to hold requests open. */
let answerPut: (put: Put) => Response | Promise<Response>;

function renderPane() {
	render(
		<QueryClientProvider client={createQueryClient()}>
			<ToastProvider>
				<LayoutStoreContext.Provider value={createLayoutStore()}>
					<FileTreePane
						workspaceId={WORKSPACE.id}
						project={PROJECT}
						onSearch={() => {}}
					/>
				</LayoutStoreContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	useFileViewStore.setState({ byProject: {} });
	puts = [];
	answerPut = () => json(200, { size: 1, mtimeMs: 0 });
	stubFetch((url, init) => {
		if (init?.method === "PUT") {
			const put = {
				path: new URL(url, "http://x").searchParams.get("path") ?? "",
				replace: new Headers(init.headers).get("if-match") === "*",
			};
			puts.push(put);
			return answerPut(put);
		}
		if (url.includes("/terminals")) return json(200, { terminals: [] });
		if (url.includes("/git/status")) return json(200, NO_CHANGES);
		if (url.includes("/tree?path=")) return json(200, ROOT);
		throw new Error(`unexpected request: ${url}`);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const exists = () =>
	json(409, { code: "FILE_EXISTS", message: "that name is already taken" });

function file(name: string, size = 3): File {
	const made = new File(["abc"], name);
	if (size !== 3) Object.defineProperty(made, "size", { value: size });
	return made;
}

/** The hidden picker, given files. */
function pick(...files: File[]) {
	fireEvent.change(screen.getByTestId("files-upload-input"), { target: { files } });
}

/** A drag carrying files, as the browser hands it to the drop handlers. */
function transfer(...files: File[]) {
	return { types: ["Files"], files };
}

describe("uploading to the file tree", () => {
	/** SPEC.md §11.2: the picker uploads into the project root, with "must not exist". */
	it("uploads picked files to the project root without replacing anything", async () => {
		renderPane();
		await screen.findByText("README.md");
		pick(file("a.txt"), file("b.txt"));

		await waitFor(() => expect(puts).toHaveLength(2));
		expect(puts.map((put) => put.path).sort()).toEqual(["a.txt", "b.txt"]);
		expect(puts.some((put) => put.replace)).toBe(false);
		expect((screen.getByTestId("files-upload-input") as HTMLInputElement).value).toBe(
			"",
		);
	});

	/** SPEC.md §11.2: a folder's menu uploads into that folder. */
	it("uploads into the folder whose menu opened the picker", async () => {
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-src"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-upload"));
		pick(file("deep.txt"));

		await waitFor(() => expect(puts).toHaveLength(1));
		expect(puts[0]?.path).toBe("src/deep.txt");
	});

	/** SPEC.md §11.2: files dropped on a folder row upload into it. */
	it("uploads files dropped on a folder row into that folder", async () => {
		renderPane();
		const folder = (await screen.findByTestId("file-row-src")).querySelector(
			".pk-tree-row",
		) as HTMLElement;
		const dataTransfer = transfer(file("dropped.txt"));
		fireEvent.dragEnter(folder, { dataTransfer });
		fireEvent.dragOver(folder, { dataTransfer });
		fireEvent.drop(folder, { dataTransfer });

		await waitFor(() => expect(puts).toHaveLength(1));
		expect(puts[0]?.path).toBe("src/dropped.txt");
		expect(screen.queryByTestId("file-tree-root-hint")).toBeNull();
	});

	/** SPEC.md §11.2: a drop anywhere else in the pane goes to the project root. */
	it("uploads files dropped on the pane to the project root", async () => {
		renderPane();
		await screen.findByText("README.md");
		const body = screen.getByTestId("file-tree-body");
		const dataTransfer = transfer(file("loose.txt"), file("also.txt"));
		fireEvent.dragEnter(body, { dataTransfer });
		fireEvent.drop(body, { dataTransfer });

		await waitFor(() => expect(puts).toHaveLength(2));
		expect(puts.map((put) => put.path).sort()).toEqual(["also.txt", "loose.txt"]);
		await waitFor(() => expect(body.getAttribute("data-upload-root")).toBeNull());
	});

	/** SPEC.md §11.2: a drag with no files in it uploads nothing. */
	it("uploads nothing when a drop carries no files", async () => {
		renderPane();
		await screen.findByText("README.md");
		const body = screen.getByTestId("file-tree-body");
		fireEvent.drop(body, { dataTransfer: transfer() });
		fireEvent.change(screen.getByTestId("files-upload-input"), {
			target: { files: [] },
		});

		expect(puts).toEqual([]);
	});

	/** SPEC.md §11.2, §24: a name the agent would refuse is refused here, with the reason. */
	it("refuses a bad name with a toast and still uploads the good files", async () => {
		renderPane();
		await screen.findByText("README.md");
		pick(file(".."), file("good.txt"));

		expect(await screen.findByText(/cannot be uploaded/)).toBeDefined();
		await waitFor(() => expect(puts).toHaveLength(1));
		expect(puts[0]?.path).toBe("good.txt");
	});

	/** SPEC.md §11.2: the size cap is checked in the browser before anything is sent. */
	it("refuses a file over the size cap without sending it", async () => {
		renderPane();
		await screen.findByText("README.md");
		pick(file("huge.bin", 60 * 1024 * 1024));

		expect(await screen.findByText(/Files must be .* MB or smaller/)).toBeDefined();
		expect(puts).toEqual([]);
	});

	/** SPEC.md §11.2: a clash offers Replace, and Replace sends the overwrite condition. */
	it("offers Replace after a clash and overwrites when it is chosen", async () => {
		answerPut = (put) => (put.replace ? json(200, { size: 3, mtimeMs: 0 }) : exists());
		renderPane();
		await screen.findByText("README.md");
		pick(file("README.md"));

		fireEvent.click(await screen.findByTestId("upload-replace"));

		await waitFor(() => expect(puts).toHaveLength(2));
		expect(puts.map((put) => put.path)).toEqual(["README.md", "README.md"]);
		expect(puts.map((put) => put.replace)).toEqual([false, true]);
		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
	});

	/** SPEC.md §25.8: after Replace the toast is gone, so focus goes back to the control that had it. */
	it("returns focus to the control that held it when Replace is chosen", async () => {
		answerPut = (put) => (put.replace ? json(200, { size: 3, mtimeMs: 0 }) : exists());
		renderPane();
		await screen.findByText("README.md");
		const opener = screen.getByTestId("files-new");
		opener.focus();
		pick(file("README.md"));

		const replace = await screen.findByTestId("upload-replace");
		replace.focus();
		fireEvent.click(replace);

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		expect(document.activeElement).toBe(opener);
	});

	/** SPEC.md §25.8: when focus was on the page body before the upload, it lands on the replaced file's row. */
	it("focuses the replaced file's row when nothing held focus", async () => {
		answerPut = (put) => (put.replace ? json(200, { size: 3, mtimeMs: 0 }) : exists());
		renderPane();
		await screen.findByText("README.md");
		pick(file("README.md"));

		const replace = await screen.findByTestId("upload-replace");
		replace.focus();
		fireEvent.click(replace);

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		expect(document.activeElement).toBe(screen.getByTestId("file-row-README.md"));
	});

	/** SPEC.md §25.8: a control that is still mounted but takes no focus is not a place to return to. */
	it("focuses the replaced file's row when the opener no longer takes focus", async () => {
		answerPut = (put) => (put.replace ? json(200, { size: 3, mtimeMs: 0 }) : exists());
		renderPane();
		await screen.findByText("README.md");
		const opener = screen.getByTestId("files-new") as HTMLButtonElement;
		opener.focus();
		pick(file("README.md"));

		const replace = await screen.findByTestId("upload-replace");
		opener.disabled = true;
		replace.focus();
		fireEvent.click(replace);

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		expect(document.activeElement).toBe(screen.getByTestId("file-row-README.md"));
	});

	/** SPEC.md §25.8: Escape on the toast leaves focus on the empty toast stack, so it goes back to the opener. */
	it("returns focus to the opener when the toast is dismissed with Escape", async () => {
		answerPut = () => exists();
		renderPane();
		await screen.findByText("README.md");
		const opener = screen.getByTestId("files-new");
		opener.focus();
		pick(file("README.md"));

		const replace = await screen.findByTestId("upload-replace");
		replace.focus();
		fireEvent.keyDown(replace, { key: "Escape" });

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(opener));
	});

	/** SPEC.md §25.8: dismissing the toast never takes focus from a control the person moved to. */
	it("leaves focus alone when the toast closes while focus is elsewhere", async () => {
		answerPut = () => exists();
		renderPane();
		await screen.findByText("README.md");
		const opener = screen.getByTestId("files-new");
		opener.focus();
		pick(file("README.md"));

		const replace = await screen.findByTestId("upload-replace");
		const elsewhere = screen.getByTestId("file-row-README.md");
		elsewhere.focus();
		fireEvent.keyDown(replace, { key: "Escape" });

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(document.activeElement).toBe(elsewhere);
	});

	/** SPEC.md §25.8: a replaced file inside a closed folder has no row, so the tree's tab stop takes focus. */
	it("focuses the tree's tab stop when the replaced file's row is not drawn", async () => {
		answerPut = (put) => (put.replace ? json(200, { size: 3, mtimeMs: 0 }) : exists());
		renderPane();
		fireEvent.keyDown(await screen.findByTestId("file-menu-src"), { key: "Enter" });
		fireEvent.click(await screen.findByTestId("row-upload"));
		pick(file("deep.txt"));

		const replace = await screen.findByTestId("upload-replace");
		replace.focus();
		fireEvent.click(replace);

		await waitFor(() => expect(screen.queryByTestId("upload-replace")).toBeNull());
		const active = document.activeElement as HTMLElement;
		expect(active.getAttribute("role")).toBe("treeitem");
		expect(active.tabIndex).toBe(0);
	});

	/** SPEC.md §11.2: a failed Replace is reported, and does not offer Replace again. */
	it("reports a failure of the overwrite itself", async () => {
		answerPut = (put) =>
			put.replace ? json(500, { code: "INTERNAL", message: "boom" }) : exists();
		renderPane();
		await screen.findByText("README.md");
		pick(file("README.md"));
		fireEvent.click(await screen.findByTestId("upload-replace"));

		expect(await screen.findByText("That did not work")).toBeDefined();
		expect(puts.map((put) => put.replace)).toEqual([false, true]);
		expect(screen.queryByTestId("upload-replace")).toBeNull();
	});

	/** SPEC.md §11.2: any other failure is a plain toast, with no Replace button. */
	it("reports another upload failure without offering Replace", async () => {
		answerPut = () => json(500, { code: "INTERNAL", message: "boom" });
		renderPane();
		await screen.findByText("README.md");
		pick(file("a.txt"));

		expect(await screen.findByText("That did not work")).toBeDefined();
		expect(screen.queryByTestId("upload-replace")).toBeNull();
	});

	/** SPEC.md §25.1: a big drop stays polite, with at most four uploads in flight. */
	it("never has more than four uploads in flight", async () => {
		let inFlight = 0;
		let peak = 0;
		const releases: (() => void)[] = [];
		answerPut = () => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			return new Promise<Response>((resolve) => {
				releases.push(() => {
					inFlight -= 1;
					resolve(json(200, { size: 1, mtimeMs: 0 }));
				});
			});
		};
		renderPane();
		await screen.findByText("README.md");
		pick(...["a", "b", "c", "d", "e", "f"].map((name) => file(`${name}.txt`)));

		await waitFor(() => expect(puts).toHaveLength(4));
		expect(peak).toBe(4);
		// Finishing one lets the next start.
		releases.shift()?.();
		await waitFor(() => expect(puts).toHaveLength(5));
		releases.shift()?.();
		await waitFor(() => expect(puts).toHaveLength(6));
		expect(peak).toBe(4);
	});
});
