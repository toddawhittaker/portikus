/**
 * Saving a file also refreshes that file's diff (SPEC.md §12.6): the link
 * between a file tab's autosave and an open diff tab, without waiting for
 * the project events socket to say the same thing.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type * as React from "react";
import { afterEach, expect, test, vi } from "vitest";
import { createQueryClient } from "../api/queryClient.js";
import {
	fileKeys,
	selectionDownloadUrl,
	useExtractProgress,
	useFile,
	useFileMutations,
	useSaveFile,
} from "./queries.js";

const WORKSPACE = "ws-1";
const PROJECT = "p-1";
const PATH = "src/app.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function busy(): Response {
	return new Response(
		JSON.stringify({ code: "TOO_MANY_RELAYS", message: "Too many file transfers." }),
		{ status: 429, headers: { "content-type": "application/json" } },
	);
}

function textFile(): Response {
	return new Response("hello\n", {
		status: 200,
		headers: { "content-type": "text/plain; charset=utf-8", etag: "v1" },
	});
}

function wrapperFor() {
	const queryClient = createQueryClient();
	return ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

test("a successful save invalidates the diff of the same file", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async () =>
				new Response(JSON.stringify({ etag: "v2", size: 6 }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		),
	);
	const queryClient = createQueryClient();
	const invalidate = vi.spyOn(queryClient, "invalidateQueries");
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);

	const { result } = renderHook(() => useSaveFile(WORKSPACE, PROJECT, PATH), {
		wrapper,
	});
	result.current.mutate({ text: "hello\n", etag: "v1" });

	await waitFor(() => expect(result.current.isSuccess).toBe(true));
	expect(invalidate).toHaveBeenCalledWith({
		queryKey: fileKeys.diff(WORKSPACE, PROJECT, PATH),
	});
});

test("a move that replaces an open file forgets the overwritten file's read", async () => {
	// The tab moved onto b.txt remounts with its unsaved text. The cached read
	// of the b.txt it replaced must not reach it, or it opens as a conflict
	// with text no longer on disk (SPEC.md §13.3).
	const fetch = vi.fn(async (input: string, init?: RequestInit) => {
		if (init?.method === "POST") return new Response(null, { status: 204 });
		if (input.includes("b.txt")) {
			// The read after the move never answers: what the cache holds until
			// then is what a pane mounting at b.txt sees.
			return new Promise<Response>(() => {});
		}
		return textFile();
	});
	vi.stubGlobal("fetch", fetch);
	const queryClient = createQueryClient();
	const key = fileKeys.file(WORKSPACE, PROJECT, "b.txt");
	queryClient.setQueryData(key, { text: "from b\n", etag: "old-b", size: 7 });
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);

	const { result } = renderHook(() => useFileMutations(WORKSPACE, PROJECT), {
		wrapper,
	});
	await act(() =>
		result.current.move.mutateAsync({ from: "a.txt", to: "b.txt", replace: true }),
	);

	expect(queryClient.getQueryData(key)).toBeUndefined();
});

test("a selection download names every path once each, escaped", () => {
	expect(selectionDownloadUrl(WORKSPACE, PROJECT, ["src/a b.ts", "docs"])).toBe(
		`/workspaces/${WORKSPACE}/projects/${PROJECT}/download?path=src%2Fa+b.ts&path=docs`,
	);
});

test("a selection whose link would be too long to send has no link", () => {
	// Long names deep in folders: under the item limit, over a safe URL length.
	const deep = `${"folder-with-a-long-name/".repeat(10)}`;
	const paths = Array.from({ length: 60 }, (_, index) => `${deep}file-${index}.ts`);
	expect(selectionDownloadUrl(WORKSPACE, PROJECT, paths)).toBeNull();
	expect(selectionDownloadUrl(WORKSPACE, PROJECT, paths.slice(0, 10))).not.toBeNull();
});

test("extraction progress is read from the agent while it is shown", async () => {
	const fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify({ done: 3, total: 10 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = createQueryClient();
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
	const { result } = renderHook(() => useExtractProgress(WORKSPACE, PROJECT), {
		wrapper,
	});
	await waitFor(() => expect(result.current.data).toEqual({ done: 3, total: 10 }));
	expect(fetchMock).toHaveBeenCalledWith(
		`/workspaces/${WORKSPACE}/projects/${PROJECT}/extract/progress`,
		expect.anything(),
	);
});

/**
 * A workspace streams at most four file reads through the API at once and
 * answers a fifth 429 TOO_MANY_RELAYS (SPEC.md §24.2). A rename that opens
 * up to 19 files at once (§13.6) must wait for a slot, not fail the read.
 */
test("a file read refused because the workspace's relays are busy is tried again", async () => {
	const busy = () =>
		new Response(
			JSON.stringify({ code: "TOO_MANY_RELAYS", message: "Too many file transfers." }),
			{ status: 429, headers: { "content-type": "application/json" } },
		);
	const fetchMock = vi
		.fn()
		.mockResolvedValueOnce(busy())
		.mockResolvedValueOnce(busy())
		.mockResolvedValue(
			new Response("hello\n", {
				status: 200,
				headers: { "content-type": "text/plain; charset=utf-8", etag: "v1" },
			}),
		);
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = createQueryClient();
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);

	const { result } = renderHook(() => useFile(WORKSPACE, PROJECT, PATH), { wrapper });

	await waitFor(() => expect(result.current.data?.text).toBe("hello\n"), {
		timeout: 5_000,
	});
	expect(fetchMock).toHaveBeenCalledTimes(3);
});

test("a file read refused for another reason is not tried again", async () => {
	const fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify({ code: "RATE_LIMITED", message: "Slow down." }), {
				status: 429,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = createQueryClient();
	const wrapper = ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);

	const { result } = renderHook(() => useFile(WORKSPACE, PROJECT, PATH), { wrapper });

	await waitFor(() => expect(result.current.isError).toBe(true));
	expect(fetchMock).toHaveBeenCalledTimes(1);
});

/**
 * The wait grows 250, 500, 1000, 2000 ms, then stays at 2 s, with the jitter
 * pinned to its top so the gaps are exact; a read gives up once the next wait
 * would pass 30 s in all (SPEC.md §24.2).
 */
test("a busy read backs off and keeps trying for about 30 seconds", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(1);
	const times: number[] = [];
	const fetchMock = vi.fn(async () => {
		times.push(Date.now());
		return busy();
	});
	vi.stubGlobal("fetch", fetchMock);

	const { result } = renderHook(() => useFile(WORKSPACE, PROJECT, PATH), {
		wrapper: wrapperFor(),
	});
	await act(async () => {
		await vi.advanceTimersByTimeAsync(60_000);
	});

	const gaps = times.slice(1).map((time, i) => time - (times[i] ?? 0));
	expect(gaps.slice(0, 6)).toEqual([250, 500, 1000, 2000, 2000, 2000]);
	const spent = (times.at(-1) ?? 0) - (times[0] ?? 0);
	expect(spent).toBeGreaterThan(26_000);
	expect(spent).toBeLessThanOrEqual(30_000);
	expect(result.current.isError).toBe(true);
	expect((result.current.error as { code?: string }).code).toBe("TOO_MANY_RELAYS");
});

test("a read that waits many seconds for a slot still opens", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	let calls = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => (++calls <= 14 ? busy() : textFile())),
	);

	const { result } = renderHook(() => useFile(WORKSPACE, PROJECT, PATH), {
		wrapper: wrapperFor(),
	});
	await act(async () => {
		await vi.advanceTimersByTimeAsync(30_000);
	});

	expect(result.current.data?.text).toBe("hello\n");
	expect(calls).toBe(15);
});

test("a save refused because the relays are busy is tried again with the same conditions", async () => {
	vi.useFakeTimers();
	vi.spyOn(Math, "random").mockReturnValue(0);
	const fetchMock = vi
		.fn()
		.mockResolvedValueOnce(busy())
		.mockResolvedValueOnce(busy())
		.mockResolvedValue(
			new Response(JSON.stringify({ etag: "v2", size: 6 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	vi.stubGlobal("fetch", fetchMock);

	const { result } = renderHook(() => useSaveFile(WORKSPACE, PROJECT, PATH), {
		wrapper: wrapperFor(),
	});
	await act(async () => {
		result.current.mutate({ text: "hello\n", etag: "v1" });
		await vi.advanceTimersByTimeAsync(5_000);
	});

	expect(result.current.data).toEqual({ etag: "v2" });
	expect(fetchMock).toHaveBeenCalledTimes(3);
	for (const [, init] of fetchMock.mock.calls) {
		expect(init).toMatchObject({ method: "PUT", body: "hello\n" });
		expect(init.headers).toMatchObject({ "if-match": "v1" });
	}
});

test("a save refused for another reason is not tried again", async () => {
	const fetchMock = vi.fn(
		async () =>
			new Response(JSON.stringify({ code: "RATE_LIMITED", message: "Slow down." }), {
				status: 429,
				headers: { "content-type": "application/json" },
			}),
	);
	vi.stubGlobal("fetch", fetchMock);

	const { result } = renderHook(() => useSaveFile(WORKSPACE, PROJECT, PATH), {
		wrapper: wrapperFor(),
	});
	result.current.mutate({ text: "x", etag: "v1" });

	await waitFor(() => expect(result.current.isError).toBe(true));
	expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("a save that lost a race is a conflict at once, not tried again", async () => {
	const fetchMock = vi.fn(
		async () => new Response(null, { status: 412, headers: { etag: "v9" } }),
	);
	vi.stubGlobal("fetch", fetchMock);

	const { result } = renderHook(() => useSaveFile(WORKSPACE, PROJECT, PATH), {
		wrapper: wrapperFor(),
	});
	result.current.mutate({ text: "x", etag: "v1" });

	await waitFor(() => expect(result.current.isError).toBe(true));
	expect(result.current.error).toMatchObject({ name: "FileConflictError", etag: "v9" });
	expect(fetchMock).toHaveBeenCalledTimes(1);
});
