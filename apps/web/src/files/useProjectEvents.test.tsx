import type { FsEvent } from "@portikus/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeWebSocket } from "../test-utils.js";
import { fileKeys } from "./queries.js";
import {
	applyInvalidations,
	invalidationsFor,
	useProjectEvents,
} from "./useProjectEvents.js";

function frame(partial: Partial<FsEvent> = {}): FsEvent {
	return { type: "fs", paths: [], git: false, truncated: false, ...partial };
}

test("each path asks for its own directory and its own file", () => {
	const work = invalidationsFor([frame({ paths: ["src/a.ts", "README.md"] })]);
	expect(work.trees.sort()).toEqual(["", "src"]);
	expect(work.files.sort()).toEqual(["README.md", "src/a.ts"]);
	expect(work.all).toBe(false);
});

// SPEC.md §12.3: editing a tracked file changes what Git reports, so an
// ordinary write has to refresh the status too.
test("a frame with paths but no git flag still asks for the Git status", () => {
	expect(invalidationsFor([frame({ paths: ["README.md"] })]).git).toBe(true);
});

test("a frame that names nothing at all asks for nothing", () => {
	const work = invalidationsFor([frame()]);
	expect(work.git).toBe(false);
	expect(work.all).toBe(false);
});

test("a git frame asks for the Git status and nothing else", () => {
	const work = invalidationsFor([frame({ git: true })]);
	expect(work.git).toBe(true);
	expect(work.trees).toEqual([]);
	expect(work.files).toEqual([]);
});

test("a truncated frame asks for everything and drops the path list", () => {
	const work = invalidationsFor([
		frame({ paths: ["src/a.ts"] }),
		frame({ truncated: true, git: true }),
	]);
	expect(work.all).toBe(true);
	expect(work.git).toBe(true);
	expect(work.trees).toEqual([]);
	expect(work.files).toEqual([]);
});

test("a batch refetches each named key once", () => {
	const client = new QueryClient();
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockReturnValue(Promise.resolve());
	applyInvalidations(client, "ws", "pid", {
		git: true,
		trees: ["src"],
		files: ["src/a.ts"],
		all: false,
	});
	const keys = invalidate.mock.calls.map((call) => call[0]?.queryKey);
	expect(keys).toContainEqual(fileKeys.git("ws", "pid", false));
	expect(keys).toContainEqual(fileKeys.git("ws", "pid", true));
	expect(keys).toContainEqual(fileKeys.tree("ws", "pid", "src"));
	expect(keys).toContainEqual(fileKeys.file("ws", "pid", "src/a.ts"));
	expect(keys).toContainEqual(fileKeys.diff("ws", "pid", "src/a.ts"));
});

test("a git frame rewrites every open diff of the project", () => {
	const client = new QueryClient();
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockReturnValue(Promise.resolve());
	applyInvalidations(client, "ws", "pid", {
		git: true,
		trees: [],
		files: [],
		all: false,
	});
	const predicate = invalidate.mock.calls
		.map((call) => call[0]?.predicate)
		.find((value) => value !== undefined);
	if (!predicate) throw new Error("a git frame needs a diff predicate");
	const match = (queryKey: readonly unknown[]) => predicate({ queryKey } as never);
	expect(match(fileKeys.diff("ws", "pid", "a.ts"))).toBe(true);
	expect(match(fileKeys.diff("ws", "other", "a.ts"))).toBe(false);
});

test("everything is refetched by a predicate that matches this project only", () => {
	const client = new QueryClient();
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockReturnValue(Promise.resolve());
	applyInvalidations(client, "ws", "pid", {
		git: false,
		trees: [],
		files: [],
		all: true,
	});
	expect(invalidate).toHaveBeenCalledTimes(1);
	const predicate = invalidate.mock.calls[0]?.[0]?.predicate;
	if (!predicate) throw new Error("the whole-project refetch needs a predicate");
	const match = (queryKey: readonly unknown[]) => predicate({ queryKey } as never);
	expect(match(fileKeys.tree("ws", "pid", "src"))).toBe(true);
	expect(match(fileKeys.file("ws", "pid", "src/a.ts"))).toBe(true);
	expect(match(fileKeys.diff("ws", "pid", "src/a.ts"))).toBe(true);
	expect(match(fileKeys.tree("ws", "other", "src"))).toBe(false);
	expect(match(["projects", "ws"])).toBe(false);
	// A truncated batch skipped the Git status before; it must not.
	expect(match(fileKeys.git("ws", "pid", false))).toBe(true);
	expect(match(fileKeys.git("ws", "pid", true))).toBe(true);
});

/** The socket itself: when it is opened again, and when it gives up. */
function mountSocket() {
	const client = new QueryClient();
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockReturnValue(Promise.resolve());
	const view = renderHook(() => useProjectEvents("ws", "pid", false), {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	return { invalidate, unmount: view.unmount };
}

/** Close the newest socket, and let any retry timer that was set run. */
function closeLatest(code: number, waitMs: number) {
	act(() => {
		FakeWebSocket.last?.onclose?.({ code });
	});
	act(() => {
		vi.advanceTimersByTime(waitMs);
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

test("a socket the server refuses is not opened again", () => {
	for (const code of [4401, 4404, 1008]) {
		FakeWebSocket.reset();
		const { unmount } = mountSocket();
		expect(FakeWebSocket.all).toHaveLength(1);
		closeLatest(code, 60_000);
		expect(FakeWebSocket.all).toHaveLength(1);
		unmount();
	}
});

test("a socket that keeps dying young is retried more and more slowly", () => {
	mountSocket();
	expect(FakeWebSocket.all).toHaveLength(1);

	// First failure: one second.
	closeLatest(1006, 1000);
	expect(FakeWebSocket.all).toHaveLength(2);

	// Second failure: one second is no longer enough.
	act(() => {
		FakeWebSocket.last?.onclose?.({ code: 1006 });
	});
	act(() => {
		vi.advanceTimersByTime(1000);
	});
	expect(FakeWebSocket.all).toHaveLength(2);
	act(() => {
		vi.advanceTimersByTime(1000);
	});
	expect(FakeWebSocket.all).toHaveLength(3);
});

test("a socket that worked for a while is retried straight away again", () => {
	mountSocket();
	act(() => {
		FakeWebSocket.last?.onopen?.();
		vi.advanceTimersByTime(10_000);
	});
	closeLatest(1006, 1000);
	expect(FakeWebSocket.all).toHaveLength(2);

	// And the wait after that is the first one again, not a doubled one.
	act(() => {
		FakeWebSocket.last?.onopen?.();
		vi.advanceTimersByTime(10_000);
	});
	closeLatest(1006, 1000);
	expect(FakeWebSocket.all).toHaveLength(3);
});

test("young drops wait 1, 2, 4, 8, then 15 s at most; after one that lived 5 s, the next wait starts over", () => {
	mountSocket();
	const dropAndWait = (ms: number) => {
		const count = FakeWebSocket.all.length;
		act(() => {
			FakeWebSocket.last?.onclose?.({ code: 1006 });
		});
		act(() => {
			vi.advanceTimersByTime(ms - 1);
		});
		expect(FakeWebSocket.all).toHaveLength(count);
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(FakeWebSocket.all).toHaveLength(count + 1);
	};
	for (const ms of [1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) dropAndWait(ms);
	act(() => {
		vi.advanceTimersByTime(5_000);
	});
	dropAndWait(15_000);
	dropAndWait(1_000);
});

test("a reconnected socket refetches everything, because frames were missed", () => {
	const { invalidate } = mountSocket();
	act(() => {
		FakeWebSocket.last?.onopen?.();
	});
	expect(invalidate).not.toHaveBeenCalled();

	closeLatest(1006, 1000);
	act(() => {
		FakeWebSocket.last?.onopen?.();
	});
	const keys = invalidate.mock.calls.map((call) => call[0]?.queryKey);
	expect(keys).toContainEqual(fileKeys.git("ws", "pid", false));
	expect(keys).toContainEqual(fileKeys.git("ws", "pid", true));
	// The whole-project refetch is the last thing a reconnect asks for.
	const predicate = invalidate.mock.calls
		.map((call) => call[0]?.predicate)
		.filter((value) => value !== undefined)
		.at(-1);
	if (!predicate) throw new Error("a reconnect needs the whole-project refetch");
	expect(predicate({ queryKey: fileKeys.tree("ws", "pid", "src") } as never)).toBe(
		true,
	);
});

test("a frame that is neither filesystem nor a browser open is ignored", () => {
	const { invalidate } = mountSocket();
	act(() => {
		FakeWebSocket.last?.onmessage?.({ data: JSON.stringify({ type: "other" }) });
		FakeWebSocket.last?.onmessage?.({ data: "not json" });
		vi.advanceTimersByTime(1_000);
	});
	expect(invalidate).not.toHaveBeenCalled();
});

test("a browser open frame is handed up and does not refetch files", () => {
	const onBrowserOpen = vi.fn();
	const client = new QueryClient();
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockReturnValue(Promise.resolve());
	renderHook(() => useProjectEvents("ws", "pid", false, onBrowserOpen), {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	const frame = {
		type: "browser.open.request",
		requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		workspaceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		url: "https://example.com/login",
		brokerClass: "external",
		requestedAt: "2026-01-01T00:00:00.000Z",
	};
	act(() => {
		FakeWebSocket.last?.onmessage?.({ data: JSON.stringify(frame) });
		vi.advanceTimersByTime(1_000);
	});
	expect(onBrowserOpen).toHaveBeenCalledWith(frame);
	expect(invalidate).not.toHaveBeenCalled();
});

test("a project too large to watch stops reconnecting and refreshes on focus and after actions", async () => {
	const client = new QueryClient();
	const invalidate = vi
		.spyOn(client, "invalidateQueries")
		.mockReturnValue(Promise.resolve());
	const view = renderHook(() => useProjectEvents("ws", "pid", false), {
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	expect(view.result.current.limited).toBe(false);
	act(() => {
		FakeWebSocket.last?.onopen?.();
		FakeWebSocket.last?.onmessage?.({
			data: JSON.stringify({ type: "watch_limited" }),
		});
	});
	expect(view.result.current.limited).toBe(true);
	closeLatest(1000, 60_000);
	expect(FakeWebSocket.all).toHaveLength(1);

	expect(invalidate).not.toHaveBeenCalled();
	act(() => {
		window.dispatchEvent(new Event("focus"));
	});
	expect(invalidate).toHaveBeenCalled();

	invalidate.mockClear();
	await act(async () => {
		await client
			.getMutationCache()
			.build(client, {
				mutationKey: fileKeys.actions("ws", "pid"),
				mutationFn: async () => "ok",
			})
			.execute(undefined);
	});
	expect(invalidate).toHaveBeenCalled();

	// Mutations that are not file actions of this project do not refresh it.
	invalidate.mockClear();
	await act(async () => {
		await client
			.getMutationCache()
			.build(client, { mutationFn: async () => "ok" })
			.execute(undefined);
	});
	expect(invalidate).not.toHaveBeenCalled();

	// Leaving the project drops the fallback with it.
	view.unmount();
	invalidate.mockClear();
	window.dispatchEvent(new Event("focus"));
	expect(invalidate).not.toHaveBeenCalled();
});

/** SPEC.md §11.4: with hidden files shown, the socket asks for generated folders too. */
test("the socket asks for hidden files while they are shown, and reopens when that changes", () => {
	const client = new QueryClient();
	const view = renderHook(({ hidden }) => useProjectEvents("ws", "pid", hidden), {
		initialProps: { hidden: true },
		wrapper: ({ children }) => (
			<QueryClientProvider client={client}>{children}</QueryClientProvider>
		),
	});
	expect(FakeWebSocket.last?.url).toMatch(/\/projects\/pid\/events\?hidden=1$/);

	view.rerender({ hidden: false });
	expect(FakeWebSocket.all).toHaveLength(2);
	expect(FakeWebSocket.last?.url).toMatch(/\/projects\/pid\/events$/);
	view.unmount();
});
