import { CloseCode } from "@portikus/contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createStatusSender, STATUS_HIGH_WATER_BYTES } from "./status-sender.js";

/**
 * Status pushes to a browser socket (SPEC.md §24.2): a workspace agent that
 * floods updates must not make the API buffer without limit, and a browser
 * that keeps up must still end on the newest state.
 */

const limits = { intervalMs: 250, highWater: 1000, behindCloseMs: 5000 };

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

function harness() {
	const socket = {
		OPEN: 1,
		readyState: 1,
		bufferedAmount: 0,
		sent: [] as string[],
		closed: null as [number, string] | null,
		send(data: string) {
			this.sent.push(data);
		},
		close(code: number, reason: string) {
			this.closed = [code, reason];
			this.readyState = 2;
		},
	};
	return { socket, sender: createStatusSender(socket, limits) };
}

const text = (value: string) => () => value;

test("the first push goes out at once", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	expect(socket.sent).toEqual(["a"]);
});

test("a repeat of the last message of its kind is dropped", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	vi.advanceTimersByTime(300);
	sender.push("listening", text("a"));
	vi.advanceTimersByTime(300);
	expect(socket.sent).toEqual(["a"]);

	// The same text under another kind is not a repeat.
	sender.push("workspace", text("a"));
	expect(socket.sent).toEqual(["a", "a"]);
});

test("pushes inside the window fold into the newest, sent when it opens", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	const built: string[] = [];
	for (const value of ["b", "c", "d"]) {
		sender.push("listening", () => {
			built.push(value);
			return value;
		});
	}
	vi.advanceTimersByTime(249);
	expect(socket.sent).toEqual(["a"]);
	vi.advanceTimersByTime(1);
	expect(socket.sent).toEqual(["a", "d"]);
	// A message replaced before its turn is never built.
	expect(built).toEqual(["d"]);

	// Nothing waiting: the next push after the window goes out at once.
	vi.advanceTimersByTime(250);
	sender.push("listening", text("e"));
	expect(socket.sent).toEqual(["a", "d", "e"]);
});

test("a flood sends at most once per window", () => {
	const { socket, sender } = harness();
	for (let i = 0; i < 1000; i += 1) {
		sender.push("listening", text(`v${i}`));
		vi.advanceTimersByTime(1);
	}
	vi.advanceTimersByTime(250);
	// 1000 ms of pushes: the first at once, then one per 250 ms window.
	expect(socket.sent.length).toBeLessThanOrEqual(6);
	expect(socket.sent.at(-1)).toBe("v999");
});

test("each kind keeps its own newest message", () => {
	const { socket, sender } = harness();
	sender.push("workspace", text("w1"));
	sender.push("listening", text("l1"));
	sender.push("layout:p1", text("p1"));
	sender.push("layout:p2", text("p2"));
	sender.push("listening", text("l2"));
	vi.advanceTimersByTime(250);
	expect(socket.sent).toEqual(["w1", "l2", "p1", "p2"]);
});

test("nothing is sent while the socket is backed up, and the newest goes once it drains", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	socket.bufferedAmount = 1001;
	sender.push("listening", text("b"));
	sender.push("listening", text("c"));
	vi.advanceTimersByTime(1000);
	expect(socket.sent).toEqual(["a"]);

	socket.bufferedAmount = 1000;
	vi.advanceTimersByTime(250);
	expect(socket.sent).toEqual(["a", "c"]);
	expect(socket.closed).toBeNull();
});

test("a socket that stays behind with news waiting is closed", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	socket.bufferedAmount = 5000;
	sender.push("listening", text("b"));
	// Behind from the first window (250 ms) on; closed 5 s later.
	vi.advanceTimersByTime(5249);
	expect(socket.closed).toBeNull();
	vi.advanceTimersByTime(1);
	expect(socket.closed).toEqual([CloseCode.POLICY, "status updates fell behind"]);
	expect(socket.sent).toEqual(["a"]);

	// Closed: later pushes are ignored and no timer keeps running.
	sender.push("listening", text("c"));
	expect(socket.sent).toEqual(["a"]);
	expect(vi.getTimerCount()).toBe(0);
});

test("catching up resets the behind clock", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	socket.bufferedAmount = 5000;
	sender.push("listening", text("b"));
	vi.advanceTimersByTime(4000);
	socket.bufferedAmount = 0;
	vi.advanceTimersByTime(250);
	expect(socket.sent).toEqual(["a", "b"]);

	socket.bufferedAmount = 5000;
	sender.push("listening", text("c"));
	vi.advanceTimersByTime(4500);
	expect(socket.closed).toBeNull();
});

test("a closed socket is sent nothing and the sender stops", () => {
	const { socket, sender } = harness();
	socket.readyState = 3;
	sender.push("listening", text("a"));
	expect(socket.sent).toEqual([]);
	expect(vi.getTimerCount()).toBe(0);
});

test("stop drops what is waiting", () => {
	const { socket, sender } = harness();
	sender.push("listening", text("a"));
	sender.push("listening", text("b"));
	sender.stop();
	vi.advanceTimersByTime(1000);
	expect(socket.sent).toEqual(["a"]);
	expect(vi.getTimerCount()).toBe(0);
});

test("the default high-water mark is the terminal pipe's 1 MiB", () => {
	expect(STATUS_HIGH_WATER_BYTES).toBe(1024 * 1024);
});
