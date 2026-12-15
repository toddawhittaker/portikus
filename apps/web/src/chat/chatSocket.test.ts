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

test("after expectRestart a drop retries from 250 ms, doubling, and an open ends it", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	let socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	socket.drop(1000);
	socket = nextAfter(250);
	socket.drop(1006);
	socket = nextAfter(500);
	socket.open();
	// The restart is over, so the next drop waits as any other does.
	socket.drop(1006);
	nextAfter(3_000);
	expect(on.onReconnecting).toHaveBeenCalledTimes(3);
});

test("while a restart is expected a missing chat is retried, and gives up as missing after the usual attempts", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	let socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	socket.drop(1000);
	socket = nextAfter(250);
	for (const wait of [500, 1_000, 2_000]) {
		socket.drop(CloseCode.NOT_FOUND);
		socket = nextAfter(wait);
	}
	expect(on.onNotFound).not.toHaveBeenCalled();
	socket.drop(CloseCode.NOT_FOUND);
	expect(on.onNotFound).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(5 * 60_000);
	expect(FakeWebSocket.last).toBe(socket);
});

test("an expected restart that never comes lapses after a minute", () => {
	const on = events();
	const chat = openChatSocket("/chat", on);
	const socket = FakeWebSocket.last as FakeWebSocket;
	socket.open();
	chat.expectRestart();
	vi.advanceTimersByTime(60_000);
	socket.drop(1006);
	nextAfter(3_000);
});
