import { CloseCode } from "@portikus/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { sessionEnded } from "../api/sessionEnded.js";
import { FakeWebSocket } from "../test-socket.js";
import {
	MAX_RECONNECT_ATTEMPTS,
	MAX_RECONNECT_MS,
	openTerminalSocket,
	QUEUED_INPUT_MAX_FRAME_BYTES,
	RECONNECT_MS,
	type TerminalSocketEvents,
} from "./terminalSocket.js";

vi.mock("../api/sessionEnded.js", () => ({ sessionEnded: vi.fn() }));

function last(): FakeWebSocket {
	const socket = FakeWebSocket.all.at(-1);
	if (!socket) throw new Error("no socket");
	return socket;
}

function events(): TerminalSocketEvents {
	return {
		size: () => ({ cols: 80, rows: 24 }),
		onOpen: vi.fn(),
		onClose: vi.fn(),
		onReconnecting: vi.fn(),
		onLost: vi.fn(),
		onTooMany: vi.fn(),
		onOutput: vi.fn(),
		onFirstOutput: vi.fn(),
		onExit: vi.fn(),
		onGone: vi.fn(),
		onError: vi.fn(),
		onCwd: vi.fn(),
		onScreen: vi.fn(),
		onClear: vi.fn(),
		onAgent: vi.fn(),
	};
}

beforeEach(() => {
	FakeWebSocket.reset();
	vi.useFakeTimers();
	vi.stubGlobal("WebSocket", FakeWebSocket);
	vi.mocked(sessionEnded).mockClear();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

test("connects to the terminal's socket with the pane's size (SPEC.md §9.7)", () => {
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	expect(last().url).toMatch(/\/workspaces\/w1\/terminals\/t1\/ws\?cols=80&rows=24$/);
	expect(last().binaryType).toBe("arraybuffer");
});

test("a dropped socket retries with a doubling wait, capped at the maximum", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().open();
	let wait = RECONNECT_MS;
	for (let drop = 0; drop < MAX_RECONNECT_ATTEMPTS - 1; drop++) {
		const before = FakeWebSocket.all.length;
		last().drop(1006);
		expect(handlers.onReconnecting).toHaveBeenCalledTimes(drop + 1);
		vi.advanceTimersByTime(wait - 1);
		expect(FakeWebSocket.all.length).toBe(before);
		vi.advanceTimersByTime(1);
		expect(FakeWebSocket.all.length).toBe(before + 1);
		wait = Math.min(wait * 2, MAX_RECONNECT_MS);
	}
});

test("an open socket resets the backoff and the attempt count", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().drop(1006);
	vi.advanceTimersByTime(RECONNECT_MS);
	last().drop(1006);
	vi.advanceTimersByTime(RECONNECT_MS * 2);
	last().open();
	const before = FakeWebSocket.all.length;
	last().drop(1006);
	vi.advanceTimersByTime(RECONNECT_MS);
	expect(FakeWebSocket.all.length).toBe(before + 1);
	expect(handlers.onLost).not.toHaveBeenCalled();
});

test("five failed attempts in a row stop retrying and report the terminal lost", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	for (let attempt = 1; attempt < MAX_RECONNECT_ATTEMPTS; attempt++) {
		last().drop(1006);
		vi.runOnlyPendingTimers();
	}
	expect(FakeWebSocket.all.length).toBe(MAX_RECONNECT_ATTEMPTS);
	last().drop(1006);
	expect(handlers.onLost).toHaveBeenCalledTimes(1);
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(MAX_RECONNECT_ATTEMPTS);
});

test.each([
	["policy", CloseCode.POLICY],
	["message too big", 1009],
	["server error", CloseCode.SERVER_ERROR],
])("a %s close is fatal: no retry", (_name, code) => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().open();
	last().drop(code);
	expect(handlers.onLost).toHaveBeenCalledTimes(1);
	expect(handlers.onReconnecting).not.toHaveBeenCalled();
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(1);
});

test("a too-many-sockets close says so and does not retry (SPEC.md §24.13)", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().drop(CloseCode.TOO_MANY_SOCKETS);
	expect(handlers.onTooMany).toHaveBeenCalledTimes(1);
	expect(handlers.onLost).not.toHaveBeenCalled();
	expect(handlers.onReconnecting).not.toHaveBeenCalled();
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(1);
});

test("a session-ended close hands over to sessionEnded and does not retry (SPEC.md §5.3)", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().open();
	last().drop(CloseCode.SESSION_ENDED);
	expect(sessionEnded).toHaveBeenCalledTimes(1);
	expect(handlers.onLost).not.toHaveBeenCalled();
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(1);
});

test("an exit frame stops the socket for good", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().open();
	last().text({ type: "exit" });
	expect(handlers.onExit).toHaveBeenCalledTimes(1);
	expect(last().closed).toBe(true);
	last().drop(1006);
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(1);
	expect(handlers.onReconnecting).not.toHaveBeenCalled();
});

test("an error with a reason is a gone terminal; one without is only reported", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().open();
	last().text({ type: "error", code: "TMUX_FAILED" });
	expect(handlers.onError).toHaveBeenCalledWith("TMUX_FAILED");
	expect(last().closed).toBe(false);
	last().text({
		type: "error",
		code: "TERMINAL_NOT_FOUND",
		reason: "restarted",
		at: "x",
	});
	expect(handlers.onGone).toHaveBeenCalledTimes(1);
	expect(last().closed).toBe(true);
});

test("output is written, and the first output on each socket asks for the size again", () => {
	const handlers = events();
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().open();
	last().onmessage?.({ data: new Uint8Array([104, 105]).buffer });
	last().onmessage?.({ data: new Uint8Array([33]).buffer });
	expect(handlers.onOutput).toHaveBeenCalledTimes(2);
	expect(handlers.onFirstOutput).toHaveBeenCalledTimes(1);
	last().drop(1006);
	vi.runOnlyPendingTimers();
	last().open();
	last().onmessage?.({ data: new Uint8Array([33]).buffer });
	expect(handlers.onFirstOutput).toHaveBeenCalledTimes(2);
});

test("a frame other than input is dropped before the socket opens, and stop cancels a pending retry", () => {
	const handlers = events();
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	channel.send({ type: "resize", cols: 100, rows: 30 });
	last().open();
	expect(last().sent).toEqual([]);
	channel.send({ type: "input", data: "a" });
	expect(last().sent).toEqual([JSON.stringify({ type: "input", data: "a" })]);
	last().drop(1006);
	channel.stop();
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(1);
});

test("a size frame reaches onSize, for live help attachments (ADR 0063)", () => {
	const onSize = vi.fn();
	openTerminalSocket("/courses/c1/live-help/s1/terminals/t1/ws", {
		...events(),
		onSize,
	});
	expect(last().url).toMatch(
		/\/courses\/c1\/live-help\/s1\/terminals\/t1\/ws\?cols=80&rows=24$/,
	);
	last().open();
	last().text({ type: "size", cols: 100, rows: 30 });
	expect(onSize).toHaveBeenCalledWith(100, 30);
});

test("a close the caller takes is not retried, and a 4401 still goes to sign-in", () => {
	const onCloseCode = vi.fn((code: number) => code === CloseCode.LIVE_HELP_ENDED);
	const handlers = { ...events(), onCloseCode };
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().drop(CloseCode.LIVE_HELP_ENDED);
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(1);
	expect(handlers.onReconnecting).not.toHaveBeenCalled();
	expect(handlers.onLost).not.toHaveBeenCalled();

	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().drop(CloseCode.SESSION_ENDED);
	expect(sessionEnded).toHaveBeenCalledTimes(1);
	expect(onCloseCode).not.toHaveBeenCalledWith(CloseCode.SESSION_ENDED);

	// A code the caller does not take keeps the ordinary retry.
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	last().drop(1006);
	expect(handlers.onReconnecting).toHaveBeenCalledTimes(1);
});

function input(data: string): string {
	return JSON.stringify({ type: "input", data });
}

test("input typed while the socket connects is sent in order as it opens (SPEC.md §9.6)", () => {
	const handlers = events();
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	channel.send({ type: "input", data: "l" });
	channel.send({ type: "input", data: "s" });
	channel.send({ type: "input", data: "\r" });
	expect(last().sent).toEqual([]);
	last().open();
	channel.send({ type: "input", data: "after" });
	expect(last().sent).toEqual([input("ls\r"), input("after")]);
	expect(handlers.onOpen).toHaveBeenCalledTimes(1);
});

test("input typed while a dropped socket waits to retry goes out on the new socket", () => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	last().open();
	last().drop(1006);
	channel.send({ type: "input", data: "x" });
	vi.advanceTimersByTime(RECONNECT_MS);
	expect(FakeWebSocket.all.length).toBe(2);
	last().open();
	expect(last().sent).toEqual([input("x")]);
	expect(FakeWebSocket.all[0]?.sent).toEqual([]);
});

/** The UTF-8 size of a frame as it goes on the wire. */
function bytes(frame: string): number {
	return new TextEncoder().encode(frame).length;
}

/** The API's limit on input held before it reaches the agent (SPEC.md §24.1). */
const RELAY_HELD_BYTES = 64 * 1024;
const RELAY_HELD_FRAMES = 256;

test("queued input stops at the cap on its frame's size, and nothing after the cut is kept", () => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	const room = QUEUED_INPUT_MAX_FRAME_BYTES - bytes(input(""));
	const half = "a".repeat(room / 2);
	channel.send({ type: "input", data: half });
	// Two bytes each in UTF-8: one more than fits beside the half already kept.
	const tooMuch = "é".repeat(room / 4 + 1);
	channel.send({ type: "input", data: tooMuch });
	channel.send({ type: "input", data: "b" });
	last().open();
	expect(last().sent).toEqual([input(half)]);
});

test("input up to exactly the cap is all kept, as one frame", () => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	const all = "a".repeat(QUEUED_INPUT_MAX_FRAME_BYTES - bytes(input("")) - 1);
	channel.send({ type: "input", data: all });
	channel.send({ type: "input", data: "z" });
	last().open();
	expect(last().sent).toEqual([input(`${all}z`)]);
	expect(bytes(last().sent[0] ?? "")).toBe(QUEUED_INPUT_MAX_FRAME_BYTES);
});

test("more keys than the API holds frames for go out as one frame", () => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	const keys = Array.from({ length: RELAY_HELD_FRAMES + 44 }, (_, i) =>
		String.fromCharCode(97 + (i % 26)),
	);
	for (const key of keys) channel.send({ type: "input", data: key });
	last().open();
	expect(last().sent).toEqual([input(keys.join(""))]);
});

test("a paste heavy in escaped characters stays under the API's limit", () => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	// Each three characters take ten bytes once JSON escapes them.
	const chunk = '\u0001"\\'.repeat(1000);
	for (let i = 0; i < 30; i++) channel.send({ type: "input", data: chunk });
	last().open();
	expect(last().sent).toHaveLength(1);
	const frame = last().sent[0] ?? "";
	expect(bytes(frame)).toBeLessThanOrEqual(QUEUED_INPUT_MAX_FRAME_BYTES);
	expect(QUEUED_INPUT_MAX_FRAME_BYTES).toBeLessThan(RELAY_HELD_BYTES);
	const sent = JSON.parse(frame) as { data: string };
	expect(sent.data.length % chunk.length).toBe(0);
	expect(sent.data.length).toBeGreaterThan(0);
});

test("a connection that fails for good drops the queued input", () => {
	const handlers = events();
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
	channel.send({ type: "input", data: "lost" });
	for (let attempt = 0; attempt < MAX_RECONNECT_ATTEMPTS; attempt++) {
		last().drop(1006);
		vi.runOnlyPendingTimers();
	}
	expect(handlers.onLost).toHaveBeenCalledTimes(1);
	channel.send({ type: "input", data: "later" });
	vi.runAllTimers();
	for (const socket of FakeWebSocket.all) expect(socket.sent).toEqual([]);
});

test("a stopped socket drops its queue and queues nothing more", () => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", events());
	channel.send({ type: "input", data: "gone" });
	channel.stop();
	channel.send({ type: "input", data: "later" });
	last().open();
	expect(last().sent).toEqual([]);
});

test("a stopped socket's late close says nothing, so it cannot mark a newer socket's pane closed (SPEC.md §9.7)", () => {
	const first = events();
	const old = openTerminalSocket("/workspaces/w1/terminals/t1/ws", first);
	const oldSocket = last();
	old.stop();
	// The pane opens its next socket at once; it opens before the old one's
	// close event arrives, which a browser delivers later.
	openTerminalSocket("/workspaces/w1/terminals/t1/ws", first);
	last().open();
	oldSocket.drop(1006);
	expect(first.onOpen).toHaveBeenCalledTimes(1);
	expect(first.onClose).not.toHaveBeenCalled();
	vi.runAllTimers();
	expect(FakeWebSocket.all.length).toBe(2);
});

test.each([
	["an exit frame", { type: "exit" }],
	[
		"an error frame with a reason",
		{ type: "error", code: "TERMINAL_NOT_FOUND", reason: "restarted", at: "x" },
	],
])(
	"%s ends the socket, and the close that follows still reaches onClose once (SPEC.md §9.7)",
	(_name, frame) => {
		const handlers = events();
		openTerminalSocket("/workspaces/w1/terminals/t1/ws", handlers);
		last().open();
		last().text(frame);
		last().drop(1005);
		vi.runAllTimers();
		expect(handlers.onClose).toHaveBeenCalledTimes(1);
		expect(FakeWebSocket.all.length).toBe(1);
	},
);

test.each([
	["too many sockets", CloseCode.TOO_MANY_SOCKETS],
	["a close the caller takes", CloseCode.LIVE_HELP_ENDED],
	["a session that ended", CloseCode.SESSION_ENDED],
])("%s drops the queued input", (_name, code) => {
	const channel = openTerminalSocket("/workspaces/w1/terminals/t1/ws", {
		...events(),
		onCloseCode: (closed) => closed === CloseCode.LIVE_HELP_ENDED,
	});
	channel.send({ type: "input", data: "lost" });
	last().drop(code);
	// Nothing is left to send, even if the closed socket reported an open.
	last().open();
	expect(last().sent).toEqual([]);
});
