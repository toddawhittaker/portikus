import { CloseCode } from "@portikus/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeWebSocket } from "../test-socket.js";
import { openChatSocket } from "./chatSocket.js";

beforeEach(() => {
	vi.useFakeTimers();
	FakeWebSocket.reset();
	vi.stubGlobal("WebSocket", FakeWebSocket);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function events() {
	return {
		onOpen: vi.fn(),
		onFrame: vi.fn(),
		onReconnecting: vi.fn(),
		onLost: vi.fn(),
		onTooMany: vi.fn(),
		onNotFound: vi.fn(),
	};
}

/** The next socket comes exactly `ms` after the last one dropped. */
function nextAfter(ms: number) {
	const before = FakeWebSocket.last;
	vi.advanceTimersByTime(ms - 1);
	expect(FakeWebSocket.last).toBe(before);
	vi.advanceTimersByTime(1);
	expect(FakeWebSocket.last).not.toBe(before);
	return FakeWebSocket.last as FakeWebSocket;
}

test("a dropped socket waits 3 s and doubles, an open starts over, and the fifth drop in a row is lost", () => {
	const on = events();
	openChatSocket("/chat", on);
	let socket = FakeWebSocket.last as FakeWebSocket;
	socket.drop(1006);
	socket = nextAfter(3_000);
	socket.drop(1006);
	socket = nextAfter(6_000);
	socket.open();
	socket.drop(1006);
	socket = nextAfter(3_000);
	for (const wait of [6_000, 12_000, 24_000]) {
		socket.drop(1006);
		socket = nextAfter(wait);
	}
	expect(on.onReconnecting).toHaveBeenCalledTimes(6);
	socket.drop(1006);
	expect(on.onLost).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(5 * 60_000);
	expect(FakeWebSocket.last).toBe(socket);
});

test("a missing tab and too many sockets stop the retrying at once", () => {
	for (const [code, name] of [
		[CloseCode.NOT_FOUND, "onNotFound"],
		[CloseCode.TOO_MANY_SOCKETS, "onTooMany"],
	] as const) {
		FakeWebSocket.reset();
		const on = events();
		openChatSocket("/chat", on);
		const socket = FakeWebSocket.last as FakeWebSocket;
		socket.drop(code);
		expect(on[name]).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(5 * 60_000);
		expect(FakeWebSocket.all).toHaveLength(1);
	}
});

test("stop closes the socket and cancels a waiting retry", () => {
	const chat = openChatSocket("/chat", events());
	const socket = FakeWebSocket.last as FakeWebSocket;
	socket.drop(1006);
	chat.stop();
	vi.advanceTimersByTime(60_000);
	expect(FakeWebSocket.all).toHaveLength(1);
});

test("after expectRestart the old host's close retries from 250 ms, and an agent that refuses or times out after the API accepted is retried, doubling, until the first frame", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	let socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	// The old host still talks until it goes; that does not end the wait.
	socket.text({ type: "turn" });
	socket.drop(1000);
	socket = nextAfter(250);
	// The API accepts first, then the agent has no chat yet.
	socket.open();
	socket.drop(CloseCode.NOT_FOUND);
	socket = nextAfter(500);
	// The API gave up waiting on the agent's upgrade.
	socket.open();
	socket.drop(CloseCode.SERVER_ERROR);
	socket = nextAfter(1_000);
	socket.open();
	socket.text({ type: "snapshot" });
	// The new host answered, so the next drop waits as any other does.
	socket.drop(1006);
	nextAfter(3_000);
	expect(on.onNotFound).not.toHaveBeenCalled();
	expect(on.onLost).not.toHaveBeenCalled();
	expect(on.onReconnecting).toHaveBeenCalledTimes(4);
});

test("an expected restart retries for a minute however many times it fails, then a missing chat is missing", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	let socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	socket.drop(1000);
	socket = nextAfter(250);
	for (const wait of [500, 1_000, 2_000, 4_000, 8_000, 16_000]) {
		socket.open();
		socket.drop(CloseCode.NOT_FOUND);
		socket = nextAfter(wait);
	}
	expect(on.onNotFound).not.toHaveBeenCalled();
	// 31.75 s in; the next wait carries it past the minute.
	socket.open();
	socket.drop(CloseCode.NOT_FOUND);
	socket = nextAfter(32_000);
	socket.open();
	socket.drop(CloseCode.NOT_FOUND);
	expect(on.onNotFound).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(5 * 60_000);
	expect(FakeWebSocket.last).toBe(socket);
});

test("an expected restart that never comes lapses after a minute, and a server error is lost again", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	const socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	vi.advanceTimersByTime(60_000);
	socket.drop(CloseCode.SERVER_ERROR);
	expect(on.onLost).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(5 * 60_000);
	expect(FakeWebSocket.all).toHaveLength(1);
});

test("endRestart takes the expected restart back: a drop waits 3 s and a missing chat is missing", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	let socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	chat.endRestart();
	socket.drop(1006);
	socket = nextAfter(3_000);
	socket.open();
	chat.expectRestart();
	chat.endRestart();
	socket.drop(CloseCode.NOT_FOUND);
	expect(on.onNotFound).toHaveBeenCalledTimes(1);
});
