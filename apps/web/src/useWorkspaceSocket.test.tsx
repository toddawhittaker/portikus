import { act, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setSessionEndedHandler } from "./api/sessionEnded.js";
import { createAgentStatusStore } from "./terminal/codingAgentStatus.js";
import { FakeWebSocket, json, stubFetch, WORKSPACE } from "./test-utils.js";
import { ACTIVITY_MS, useWorkspaceSocket } from "./useWorkspaceSocket.js";

class RecordingSocket extends FakeWebSocket {
	activity() {
		return this.sent.filter((data) => data === JSON.stringify({ type: "activity" }))
			.length;
	}
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", RecordingSocket);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function openSocket() {
	const hook = renderHook(() => useWorkspaceSocket(WORKSPACE.id));
	const socket = RecordingSocket.last as RecordingSocket;
	act(() => socket.open());
	return { hook, socket };
}

test("a key press, click or paste reports activity at most once a minute", () => {
	const { socket } = openSocket();

	fireEvent.keyDown(document.body, { key: "a" });
	fireEvent.pointerDown(document.body);
	fireEvent.paste(document.body);
	expect(socket.activity()).toBe(1);

	vi.advanceTimersByTime(ACTIVITY_MS);
	fireEvent.pointerDown(document.body);
	expect(socket.activity()).toBe(2);
});

test("sendActivity reports at once, whatever the last report was", () => {
	const { hook, socket } = openSocket();
	fireEvent.keyDown(document.body, { key: "a" });
	act(() => hook.result.current.sendActivity());
	expect(socket.activity()).toBe(2);
});

test("nothing is sent before the socket opens, so the next press tries again", () => {
	renderHook(() => useWorkspaceSocket(WORKSPACE.id));
	const socket = RecordingSocket.last as RecordingSocket;
	fireEvent.keyDown(document.body, { key: "a" });
	expect(socket.sent).toEqual([]);
	act(() => socket.open());
	fireEvent.keyDown(document.body, { key: "b" });
	expect(socket.activity()).toBe(1);
});

test("the page stops listening when it leaves the workspace", () => {
	const { hook, socket } = openSocket();
	hook.unmount();
	socket.readyState = 1;
	fireEvent.keyDown(document.body, { key: "a" });
	expect(socket.activity()).toBe(0);
});

const P = "11111111-1111-4111-8111-111111111111";
const SINCE = "2026-11-01T12:00:00.000Z";
const T = "22222222-2222-4222-8222-222222222222";

function agents(state: "working" | "finished") {
	return JSON.stringify({
		type: "coding-agents",
		terminals: [
			{
				terminalId: T,
				projectId: P,
				name: "Claude",
				agent: "claude",
				state,
				since: SINCE,
			},
		],
	});
}

test("every coding-agents list reaches the store once, even two in one tick", () => {
	// Not focused, so a finish counts as news.
	const store = createAgentStatusStore(() => false);
	const alerts: unknown[] = [];
	renderHook(() =>
		useWorkspaceSocket(WORKSPACE.id, (terminals, initial) => {
			alerts.push(...store.update(terminals, initial));
		}),
	);
	const socket = RecordingSocket.last as RecordingSocket;
	act(() => socket.open());
	// The first list is a baseline; the quick finish and restart after it are not.
	act(() => {
		socket.onmessage?.({ data: agents("working") });
		expect(alerts).toEqual([]);
		socket.onmessage?.({ data: agents("finished") });
		socket.onmessage?.({ data: agents("working") });
	});
	expect(alerts).toEqual([
		expect.objectContaining({ terminalId: T, state: "finished" }),
	]);
	// The agent is working again, so nothing is unread.
	expect(store.getSnapshot().unread.has(T)).toBe(false);
});

/** A refused upgrade: the socket closes without ever opening. */
function refuseUpgrade(socket: RecordingSocket) {
	act(() => socket.onclose?.({ code: 1006 }));
}

test("a refused upgrade for a workspace that is not found stops the retrying", async () => {
	vi.useFakeTimers();
	const fetch = stubFetch((url) => {
		if (url === `/workspaces/${WORKSPACE.id}`) {
			return json(404, { code: "WORKSPACE_NOT_FOUND", message: "Workspace not found" });
		}
		throw new Error(`unexpected request: ${url}`);
	});
	const hook = renderHook(() => useWorkspaceSocket(WORKSPACE.id));
	const first = RecordingSocket.last as RecordingSocket;
	expect(hook.result.current.notFound).toBe(false);

	refuseUpgrade(first);
	await act(() => vi.advanceTimersByTimeAsync(0));

	expect(hook.result.current.notFound).toBe(true);
	expect(fetch).toHaveBeenCalledTimes(1);
	// No backoff, however long the page waits: nothing connects again.
	await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
	expect(RecordingSocket.last).toBe(first);
	expect(fetch).toHaveBeenCalledTimes(1);
});

test("a refused upgrade for a workspace that exists connects again after the backoff", async () => {
	vi.useFakeTimers();
	stubFetch(() => json(200, WORKSPACE));
	const hook = renderHook(() => useWorkspaceSocket(WORKSPACE.id));
	const first = RecordingSocket.last as RecordingSocket;

	refuseUpgrade(first);
	await act(() => vi.advanceTimersByTimeAsync(0));
	expect(hook.result.current.notFound).toBe(false);
	expect(RecordingSocket.last).toBe(first);

	await act(() => vi.advanceTimersByTimeAsync(3_000));
	expect(RecordingSocket.last).not.toBe(first);
});

test("a refused upgrade with the session gone ends the session and does not retry", async () => {
	vi.useFakeTimers();
	const ended = vi.fn();
	setSessionEndedHandler(ended);
	stubFetch(() => json(401, { code: "UNAUTHORIZED", message: "no" }));
	const hook = renderHook(() => useWorkspaceSocket(WORKSPACE.id));
	const first = RecordingSocket.last as RecordingSocket;

	refuseUpgrade(first);
	await act(() => vi.advanceTimersByTimeAsync(60_000));

	expect(ended).toHaveBeenCalledTimes(1);
	expect(hook.result.current.notFound).toBe(false);
	expect(RecordingSocket.last).toBe(first);
	setSessionEndedHandler(() => {});
});

test("a socket that opened and later closed is not asked about the workspace", async () => {
	vi.useFakeTimers();
	const fetch = stubFetch(() =>
		json(404, { code: "WORKSPACE_NOT_FOUND", message: "no" }),
	);
	const { hook, socket } = openSocket();

	act(() => socket.onclose?.({ code: 1006 }));
	await act(() => vi.advanceTimersByTimeAsync(3_000));

	expect(fetch).not.toHaveBeenCalled();
	expect(hook.result.current.notFound).toBe(false);
});

test("refused upgrades wait 3 s, then 6 s; once a socket opens, a drop retries after 3 s and the wait starts over", async () => {
	vi.useFakeTimers();
	stubFetch(() => json(200, WORKSPACE));
	renderHook(() => useWorkspaceSocket(WORKSPACE.id));
	const waitFor = async (ms: number) => {
		const before = RecordingSocket.last;
		await act(() => vi.advanceTimersByTimeAsync(ms - 1));
		expect(RecordingSocket.last).toBe(before);
		await act(() => vi.advanceTimersByTimeAsync(1));
		expect(RecordingSocket.last).not.toBe(before);
	};

	refuseUpgrade(RecordingSocket.last as RecordingSocket);
	await waitFor(3_000);
	refuseUpgrade(RecordingSocket.last as RecordingSocket);
	await waitFor(6_000);

	const opened = RecordingSocket.last as RecordingSocket;
	act(() => opened.open());
	act(() => opened.drop(1006));
	await waitFor(3_000);
	act(() => opened.open());
	act(() => opened.drop(1006));
	await waitFor(3_000);
	refuseUpgrade(RecordingSocket.last as RecordingSocket);
	await waitFor(3_000);
});
