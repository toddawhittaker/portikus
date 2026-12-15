import { ToastProvider } from "@portikus/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { stubFetch } from "../test-utils.js";
import { claimLocalLayouts } from "./local";
import { useLayoutPersistence } from "./persist";
import { createLayoutStore, type LayoutStore } from "./store";

const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const URL = `/workspaces/${WORKSPACE}/projects/${PROJECT}/layout`;

function Persisted({ store }: { store: LayoutStore }) {
	const loaded = useLayoutPersistence(WORKSPACE, PROJECT, store);
	return <span data-testid="loaded">{loaded ? "yes" : "no"}</span>;
}

function Harness({ store }: { store: LayoutStore }) {
	return (
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<Persisted store={store} />
			</ToastProvider>
		</QueryClientProvider>
	);
}

function stubLayoutApi(get: () => Response) {
	return stubFetch((_url, init) => {
		if (init?.method === "PUT")
			return new Response(null, { status: 204, headers: { etag: '"1"' } });
		return get();
	});
}

function noContent(): Response {
	return new Response(null, { status: 204, headers: { etag: '"0"' } });
}

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

test("a saved layout is loaded into the store", async () => {
	const saved = {
		tabs: [
			{
				id: "tab1",
				root: { type: "leaf", terminalId: "44444444-4444-4444-8444-444444444444" },
			},
		],
	};
	stubLayoutApi(() => new Response(JSON.stringify(saved), { status: 200 }));
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(store.getState().layout.tabs).toHaveLength(1));
	expect(store.getState().dirty).toBe(false);
});

test("several changes are saved once, a second after the last one", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubLayoutApi(noContent);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());

	act(() => {
		store.getState().addTab("a");
		store.getState().addTab("b");
	});
	act(() => {
		vi.advanceTimersByTime(500);
	});
	store.getState().addTab("c");
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(0);

	act(() => {
		vi.advanceTimersByTime(600);
	});
	const puts = fetchMock.mock.calls.filter(isPut);
	expect(puts).toHaveLength(1);
	expect(puts[0]?.[0]).toBe(URL);
	expect(JSON.parse(String(puts[0]?.[1]?.body)).tabs).toHaveLength(3);
	expect(store.getState().dirty).toBe(false);
});

test("unmounting flushes a pending save", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubLayoutApi(noContent);
	const store = createLayoutStore();
	const view = render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());

	act(() => {
		store.getState().addTab("a");
	});
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(0);
	view.unmount();
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1);
});

test("leaving the page sends a pending save with keepalive, so a reload cannot cancel it", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubLayoutApi(noContent);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());

	act(() => {
		store.getState().openPreview(3000);
	});
	act(() => {
		vi.advanceTimersByTime(1_100);
	});
	// An ordinary save, while the page stays, is a plain request.
	const first = fetchMock.mock.calls.filter(isPut);
	expect(first).toHaveLength(1);
	expect(first[0]?.[1]?.keepalive).toBe(false);
	await waitFor(() => expect(store.getState().version).toBe(1));

	// The tab is closed and the page reloaded inside the save's wait.
	act(() => {
		store.getState().closeTab("preview:3000");
	});
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1);
	window.dispatchEvent(new Event("pagehide"));
	const puts = fetchMock.mock.calls.filter(isPut);
	expect(puts).toHaveLength(2);
	expect(puts[1]?.[1]?.keepalive).toBe(true);
	expect(JSON.parse(String(puts[1]?.[1]?.body)).tabs).toEqual([]);
});

test("leaving the page while a save is in flight sends the latest layout at once", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	let finishFirst: (response: Response) => void = () => {};
	let putCount = 0;
	const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
		if (init?.method !== "PUT") return noContent();
		putCount += 1;
		if (putCount === 1)
			return new Promise<Response>((resolve) => (finishFirst = resolve));
		return new Response(null, { status: 204, headers: { etag: '"2"' } });
	});
	vi.stubGlobal("fetch", fetchMock);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(store.getState().version).toBe(0));

	// Tab A is closed (here: a preview opened) and its save starts.
	act(() => {
		store.getState().openPreview(3000);
	});
	act(() => {
		vi.advanceTimersByTime(1_100);
	});
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1);

	// Within the round trip the preview is closed and the page reloads. A
	// timer never fires on an unloading page, so the save must go now.
	act(() => {
		store.getState().closeTab("preview:3000");
	});
	window.dispatchEvent(new Event("pagehide"));
	const puts = fetchMock.mock.calls.filter(isPut);
	expect(puts).toHaveLength(2);
	expect(puts[1]?.[1]?.keepalive).toBe(true);
	expect(JSON.parse(String(puts[1]?.[1]?.body)).tabs).toEqual([]);
	// The server adds one per save, so this names the version the save in
	// flight is making; based on the old one it would always be refused.
	expect(ifMatch(puts[1])).toBe('"1"');

	// The save in flight still lands and is recorded; the announcement of
	// version 2 then brings this browser up to date.
	finishFirst(new Response(null, { status: 204, headers: { etag: '"1"' } }));
	await waitFor(() => expect(store.getState().version).toBe(1));
});

test("a layout too big for keepalive is sent as an ordinary request", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubLayoutApi(noContent);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());

	// Browsers refuse a keepalive body over 64 KiB, and layouts have no tab cap.
	act(() => {
		for (let i = 0; i < 800; i++) store.getState().openFile(`src/module-${i}/index.ts`);
	});
	window.dispatchEvent(new Event("pagehide"));
	const puts = fetchMock.mock.calls.filter(isPut);
	expect(puts).toHaveLength(1);
	expect(new TextEncoder().encode(String(puts[0]?.[1]?.body)).length).toBeGreaterThan(
		60 * 1024,
	);
	expect(puts[0]?.[1]?.keepalive).toBe(false);
});

test("a refused keepalive save leaves the layout unsaved", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
		if (init?.method === "PUT") throw new TypeError("Failed to fetch");
		return noContent();
	});
	vi.stubGlobal("fetch", fetchMock);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(store.getState().version).toBe(0));

	act(() => {
		store.getState().openPreview(3000);
	});
	window.dispatchEvent(new Event("pagehide"));
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1);
	// A page kept in the back-forward cache comes back still owing the save.
	await waitFor(() => expect(store.getState().dirty).toBe(true));
});

test("an active tab change is never saved", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubLayoutApi(noContent);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());

	act(() => {
		store.getState().setActive("tab1");
		store.getState().setFocused("a");
		vi.advanceTimersByTime(2_000);
	});
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(0);
});

function ifMatch(call: [string, RequestInit?] | undefined): string | undefined {
	return (call?.[1]?.headers as Record<string, string> | undefined)?.["if-match"];
}

function isPut(call: [string, RequestInit?]): boolean {
	return call[1]?.method === "PUT";
}

test("the selected tab and the editor view states are kept in this browser", async () => {
	vi.useFakeTimers();
	stubLayoutApi(noContent);
	localStorage.clear();
	claimLocalLayouts("user-a");
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await act(async () => {
		await Promise.resolve();
	});
	act(() => {
		store.getState().openFile("src/app.ts");
		store.getState().openFile("src/other.ts");
		store.getState().setViewState("src/app.ts", { line: 42 });
		store.getState().setViewState("src/gone.ts", { line: 7 });
	});
	act(() => {
		vi.advanceTimersByTime(400);
	});
	const saved = JSON.parse(
		localStorage.getItem(`portikus.layout.${PROJECT}`) ?? "null",
	);
	expect(saved.activeTabId).toBe("file:src/other.ts");
	// Only the tabs that are open are worth remembering.
	expect(saved.viewStates).toEqual({ "src/app.ts": { line: 42 } });
});

test("the selected tab and the view states come back on the next mount", async () => {
	stubLayoutApi(
		() =>
			new Response(
				JSON.stringify({
					tabs: [
						{
							id: "a",
							root: {
								type: "leaf",
								terminalId: "44444444-4444-4444-8444-444444444444",
							},
						},
						{ id: "file:src/app.ts", root: { type: "file", path: "src/app.ts" } },
					],
				}),
				{ status: 200 },
			),
	);
	localStorage.setItem(
		`portikus.layout.${PROJECT}`,
		JSON.stringify({
			activeTabId: "file:src/app.ts",
			viewStates: { "src/app.ts": { line: 42 } },
		}),
	);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(store.getState().layout.tabs).toHaveLength(2));
	expect(store.getState().activeTabId).toBe("file:src/app.ts");
	expect(store.getState().viewStates).toEqual({ "src/app.ts": { line: 42 } });
	localStorage.clear();
});

const LIMIT_MESSAGE = "Your saved tab layouts have reached their size limit.";

function stubSaves(status: number, code: string, message: string) {
	const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
		if (init?.method === "PUT") {
			return new Response(JSON.stringify({ code, message }), { status });
		}
		return noContent();
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

async function changeAndSave(store: LayoutStore, id: string) {
	act(() => {
		store.getState().addTab(id);
	});
	await act(async () => {
		vi.advanceTimersByTime(1_100);
	});
}

test("a save over the layout limit says so once, not on every retry", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubSaves(413, "LAYOUT_LIMIT", LIMIT_MESSAGE);
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());

	await changeAndSave(store, "a");
	await waitFor(() => expect(screen.getAllByText(LIMIT_MESSAGE)).toHaveLength(1));
	await changeAndSave(store, "b");
	await waitFor(() => expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(2));
	await act(async () => {
		await Promise.resolve();
	});
	expect(screen.getAllByText(LIMIT_MESSAGE)).toHaveLength(1);
});

test("any other failed save stays silent", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const fetchMock = stubSaves(500, "INTERNAL", "Boom.");
	const store = createLayoutStore();
	render(<Harness store={store} />);
	await waitFor(() => expect(fetchMock).toHaveBeenCalled());
	await changeAndSave(store, "a");
	await waitFor(() => expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1));
	await act(async () => {
		await Promise.resolve();
	});
	expect(screen.queryByText("Boom.")).toBeNull();
});

test.each([
	['"7"', 7],
	['"7-gzip"', 7],
	['"7-br"', 7],
])(
	"a version tagged %s is read as %i, so the next save names it",
	async (etag, version) => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
			if (init?.method === "PUT") {
				return new Response(null, { status: 204, headers: { etag: '"8"' } });
			}
			return new Response(null, { status: 204, headers: { etag } });
		});
		vi.stubGlobal("fetch", fetchMock);
		const store = createLayoutStore();
		render(<Harness store={store} />);
		await waitFor(() => expect(store.getState().version).toBe(version));

		await changeAndSave(store, "a");
		await waitFor(() => expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1));
		const put = fetchMock.mock.calls.find(isPut);
		expect(ifMatch(put)).toBe(`"${version}"`);
	},
);

test("a change made during a save that is sent as the project is left names the saved version", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const releases: Array<() => void> = [];
	const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
		if (init?.method !== "PUT") {
			return new Response(null, { status: 204, headers: { etag: '"3"' } });
		}
		// The first save is held until the test lets it finish.
		if (releases.length === 0) {
			await new Promise<void>((resolve) => releases.push(resolve));
			return new Response(null, { status: 204, headers: { etag: '"4"' } });
		}
		return new Response(null, { status: 204, headers: { etag: '"5"' } });
	});
	vi.stubGlobal("fetch", fetchMock);
	const store = createLayoutStore();
	const view = render(<Harness store={store} />);
	await waitFor(() => expect(store.getState().version).toBe(3));

	await changeAndSave(store, "first");
	await waitFor(() => expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1));
	act(() => {
		store.getState().addTab("second");
	});
	view.unmount();
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(1);

	await act(async () => {
		releases[0]?.();
	});
	await waitFor(() => expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(2));
	const second = fetchMock.mock.calls.filter(isPut)[1];
	expect(ifMatch(second)).toBe('"4"');
	const ids = JSON.parse(String(second?.[1]?.body)).tabs.map(
		(tab: { id: string }) => tab.id,
	);
	expect(ids).toEqual(["first", "second"]);
});

/** SPEC.md §9.3: a tab opened before the saved layout is read is saved after it. */
function heldRead(response: Response) {
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
		if (init?.method === "PUT") {
			return new Response(null, { status: 204, headers: { etag: '"8"' } });
		}
		await held;
		return response.clone();
	});
	vi.stubGlobal("fetch", fetchMock);
	return { fetchMock, release };
}

test("an early tab is saved once, after the saved layout is read, over its version", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const saved = {
		tabs: [{ id: "file:a.ts", root: { type: "file", path: "a.ts" } }],
	};
	const { fetchMock, release } = heldRead(
		new Response(JSON.stringify(saved), { status: 200, headers: { etag: '"7"' } }),
	);
	const store = createLayoutStore("p1");
	render(<Harness store={store} />);

	act(() => {
		store.getState().openPreview(3000);
	});
	// The save delay passes while the first read is still out.
	await act(async () => {
		vi.advanceTimersByTime(2_500);
	});
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(0);

	await act(async () => {
		release();
	});
	await waitFor(() => expect(screen.getByTestId("loaded").textContent).toBe("yes"));
	await act(async () => {
		vi.advanceTimersByTime(1_100);
	});
	const puts = fetchMock.mock.calls.filter(isPut);
	expect(puts).toHaveLength(1);
	expect(ifMatch(puts[0])).toBe('"7"');
	expect(
		JSON.parse(String(puts[0]?.[1]?.body)).tabs.map((tab: { id: string }) => tab.id),
	).toEqual(["file:a.ts", "preview:3000"]);
	expect(store.getState().version).toBe(8);
});

test("an early tab with no saved layout is saved over version 0 after the empty read", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	const { fetchMock, release } = heldRead(
		new Response(null, { status: 204, headers: { etag: '"0"' } }),
	);
	const store = createLayoutStore("p1");
	render(<Harness store={store} />);

	act(() => {
		store.getState().openPreview(3000);
	});
	await act(async () => {
		vi.advanceTimersByTime(2_500);
	});
	expect(fetchMock.mock.calls.filter(isPut)).toHaveLength(0);

	await act(async () => {
		release();
	});
	await waitFor(() => expect(screen.getByTestId("loaded").textContent).toBe("yes"));
	await act(async () => {
		vi.advanceTimersByTime(1_100);
	});
	const puts = fetchMock.mock.calls.filter(isPut);
	expect(puts).toHaveLength(1);
	expect(ifMatch(puts[0])).toBe('"0"');
	expect(store.getState().layout.tabs.map((tab) => tab.id)).toEqual(["preview:3000"]);
	expect(store.getState().version).toBe(8);
});
