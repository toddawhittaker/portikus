import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { WebSocket as ServerSocket } from "@fastify/websocket";
import type { Database } from "@portikus/db";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import { afterEach, expect, test, vi } from "vitest";
import WebSocketClient, { WebSocketServer } from "ws";
import type { AgentClient } from "../agent-client.js";
import { pipeMessages } from "./message-pipe.js";
import { pipeTerminal } from "./terminal-pipe.js";

const session = vi.hoisted(() => ({
	open: true,
	fails: false,
	hangNext: false,
	hangAll: false,
	started: 0,
	release: [] as Array<(user: object | null) => void>,
}));

vi.mock("@portikus/auth", () => ({ sessionGate: () => null }));
vi.mock("../sessions/rotate.js", () => ({
	loadOpenSession: async () => {
		session.started += 1;
		if (session.hangAll) {
			return new Promise((resolve) => session.release.push(resolve));
		}
		if (session.fails) throw new Error("database down");
		if (session.hangNext) {
			session.hangNext = false;
			return new Promise(() => {});
		}
		return session.open ? {} : null;
	},
}));

/**
 * The lifecycle both relay pipes share (SPEC.md §9.7, §13.6, §24.1): what a
 * browser may queue before the agent answers, backpressure from the browser
 * onto the agent, a session revoked mid-stream, and which close each side
 * hears when the other one ends first.
 */

const log = { info() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger;
const db = {} as Kysely<Database>;

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	session.open = true;
	session.fails = false;
	session.hangNext = false;
	session.hangAll = false;
	session.started = 0;
	session.release.length = 0;
	for (const close of closers.splice(0)) await close();
});

interface AgentEnd {
	code: number;
	reason: string;
}

/**
 * An agent that answers the upgrade only once `open` is called (at once when
 * `answer` is true), records every frame and its socket's close, and can send
 * to the browser.
 */
async function fakeAgent(answer: boolean) {
	const wss = new WebSocketServer({ noServer: true });
	const received: string[] = [];
	const closes: AgentEnd[] = [];
	const held: Array<() => void> = [];
	const sockets: WebSocketClient[] = [];
	const raw: Array<{ destroy(): void }> = [];
	const server = createHttpServer();
	server.on("upgrade", (request, socket, head) => {
		raw.push(socket);
		const accept = () =>
			wss.handleUpgrade(request, socket, head, (ws) => {
				sockets.push(ws);
				ws.on("message", (data) => received.push(data.toString()));
				ws.on("close", (code, reason) =>
					closes.push({ code, reason: reason.toString() }),
				);
			});
		if (answer) accept();
		else held.push(accept);
	});
	closers.push(async () => {
		for (const client of wss.clients) client.terminate();
		for (const socket of raw) socket.destroy();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	const port = await new Promise<number>((resolve) =>
		server.listen(0, "127.0.0.1", () =>
			resolve((server.address() as AddressInfo).port),
		),
	);
	return {
		url: `ws://127.0.0.1:${port}/agent`,
		received,
		closes,
		open: () => {
			for (const accept of held.splice(0)) accept();
		},
		upgradeArrived: () => held.length > 0,
		socket: () => sockets[0],
	};
}

/** A browser on the API's side of `pipe`, the pipe's promise, and what the browser hears. */
async function browserOn(pipe: (socket: ServerSocket) => Promise<void>) {
	const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	let done: Promise<void> | null = null;
	server.on("connection", (ws) => {
		done = pipe(ws as unknown as ServerSocket);
	});
	closers.push(async () => {
		for (const client of server.clients) client.terminate();
		await new Promise((resolve) => server.close(resolve));
	});
	const port = await new Promise<number>((resolve) =>
		server.on("listening", () => resolve((server.address() as AddressInfo).port)),
	);
	const browser = new WebSocketClient(`ws://127.0.0.1:${port}/`);
	closers.push(async () => browser.terminate());
	const heard: string[] = [];
	browser.on("message", (data) => heard.push(data.toString()));
	const closed = new Promise<AgentEnd>((resolve) =>
		browser.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
	);
	await new Promise((resolve) => browser.once("open", resolve));
	await expect.poll(() => done !== null).toBe(true);
	return { browser, heard, closed, done: () => done as unknown as Promise<void> };
}

/** A ping answered: the API has read every frame the browser sent before it. */
function roundTrip(browser: WebSocketClient): Promise<unknown> {
	const pong = new Promise((resolve) => browser.once("pong", resolve));
	browser.ping();
	return pong;
}

interface PipeCase {
	make: (url: string) => (socket: ServerSocket) => Promise<void>;
	/** Bytes a browser may queue before the agent socket is open. */
	queueBytes: number;
	queueFullReason: string;
	/** What the agent hears when the API ends the browser socket. */
	endedReason: string;
	/** What the agent hears when the browser closes with "browser-words". */
	browserClosedReason: string;
	/** What the browser hears when the agent closes with code 1000. */
	agentClosedReason: string;
}

const terminalPipe =
	(extra: Partial<Parameters<typeof pipeTerminal>[0]> = {}) =>
	(url: string) =>
	(socket: ServerSocket) =>
		pipeTerminal({
			db,
			socket,
			agent: {
				attachUrl: () => url,
				authHeader: () => "Bearer t",
			} as unknown as AgentClient,
			workspaceId: "w1",
			terminalId: "t1",
			connectionId: "c1",
			sessionToken: "s",
			log,
			cols: 80,
			rows: 24,
			...extra,
		});

const pipes: Record<string, PipeCase> = {
	"the message pipe": {
		make: (url) => (socket) =>
			pipeMessages({
				db,
				socket,
				url,
				authHeader: "Bearer t",
				workspaceId: "w1",
				sessionToken: "s",
				log,
				maxAgentFrameBytes: 1024 * 1024,
				forwardBrowserFrames: true,
				closeReason: (code, agentReason) => `ours ${code} ${agentReason.length}`,
				failureMessage: "agent socket failed",
			}),
		queueBytes: 2 * 1024 * 1024,
		queueFullReason: "too much input before the server was ready",
		endedReason: "browser closed",
		browserClosedReason: "browser closed",
		agentClosedReason: "ours 1000 11",
	},
	"the terminal pipe": {
		make: terminalPipe(),
		queueBytes: 64 * 1024,
		queueFullReason: "too much input before the terminal was ready",
		endedReason: "terminal ended",
		browserClosedReason: "browser-words",
		agentClosedReason: "terminal closed",
	},
};

for (const [name, pipe] of Object.entries(pipes)) {
	test(`${name} holds exactly its byte cap before the handshake and ends the browser one byte over`, async () => {
		const agent = await fakeAgent(false);
		const { browser, closed } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.upgradeArrived).toBe(true);
		browser.send("k".repeat(pipe.queueBytes));
		await roundTrip(browser);
		expect(browser.readyState).toBe(WebSocketClient.OPEN);

		browser.send("k");
		expect(await closed).toEqual({ code: 1009, reason: pipe.queueFullReason });
		agent.open();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(agent.received).toEqual([]);
	});

	test(`${name} stops reading the agent while the browser is backed up, and reads again once it drains`, async () => {
		const agent = await fakeAgent(true);
		const { heard } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.socket).toBeDefined();

		const buffered = vi
			.spyOn(WebSocketClient.prototype, "bufferedAmount", "get")
			.mockReturnValue(64 * 1024 * 1024);
		agent.socket()?.send("first");
		await expect.poll(() => heard).toEqual(["first"]);
		agent.socket()?.send("second");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(heard).toEqual(["first"]);

		buffered.mockRestore();
		await expect.poll(() => heard).toEqual(["first", "second"]);
	});

	test(`${name} ends both sides when the session is revoked mid-stream`, async () => {
		const agent = await fakeAgent(true);
		const { browser, closed, done } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.socket).toBeDefined();
		browser.send("before");
		await expect.poll(() => agent.received).toEqual(["before"]);

		session.open = false;
		expect(await closed).toEqual({ code: 4401, reason: "session revoked" });
		await done();
		await expect
			.poll(() => agent.closes)
			.toEqual([{ code: 1000, reason: pipe.endedReason }]);
		expect(agent.received).toEqual(["before"]);
	});

	test(`${name} closes the browser with fixed words when the agent closes first`, async () => {
		const agent = await fakeAgent(true);
		const { closed, done } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.socket).toBeDefined();

		agent.socket()?.close(1000, "agent-words");
		expect(await closed).toEqual({ code: 1000, reason: pipe.agentClosedReason });
		await done();
	});

	test(`${name} gives the browser 1000 when the agent closes with no code`, async () => {
		const agent = await fakeAgent(true);
		const { closed, done } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.socket).toBeDefined();

		agent.socket()?.close();
		expect((await closed).code).toBe(1000);
		await done();
	});

	test(`${name} closes the agent when the browser closes first`, async () => {
		const agent = await fakeAgent(true);
		const { browser, done } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.socket).toBeDefined();

		browser.close(4000, "browser-words");
		await done();
		await expect
			.poll(() => agent.closes)
			.toEqual([{ code: 4000, reason: pipe.browserClosedReason }]);
	});

	test(`${name} tells the agent 1000 when the browser closes with no code`, async () => {
		const agent = await fakeAgent(true);
		const { browser, done } = await browserOn(pipe.make(agent.url));
		await expect.poll(agent.socket).toBeDefined();

		browser.close();
		await done();
		await expect.poll(() => agent.closes.map((end) => end.code)).toEqual([1000]);
	});
}

test("the message pipe ends a browser that sends a binary frame and tells the agent", async () => {
	const agent = await fakeAgent(true);
	const { browser, closed } = await browserOn(
		pipes["the message pipe"]?.make(agent.url) as never,
	);
	await expect.poll(agent.socket).toBeDefined();

	browser.send(Buffer.from("bin"));
	expect(await closed).toEqual({ code: 1003, reason: "text frames only" });
	await expect
		.poll(() => agent.closes)
		.toEqual([{ code: 1000, reason: "browser closed" }]);
	expect(agent.received).toEqual([]);
});

test("the terminal pipe checks the session on input at most once a second", async () => {
	const agent = await fakeAgent(true);
	let checks = 0;
	const { browser } = await browserOn(
		terminalPipe({
			stillAllowed: async () => {
				checks += 1;
				return null;
			},
		})(agent.url),
	);
	await expect.poll(agent.socket).toBeDefined();
	for (let i = 0; i < 50; i += 1) browser.send(`{"type":"input","data":"${i}"}`);
	await expect.poll(() => agent.received.length).toBe(50);
	expect(checks).toBe(0);
	await expect.poll(() => checks, { timeout: 2500 }).toBeGreaterThanOrEqual(1);
});

test("the terminal pipe ends both sides when stillAllowed refuses", async () => {
	const agent = await fakeAgent(true);
	let refuse = false;
	const { closed, done } = await browserOn(
		terminalPipe({
			stillAllowed: async () => (refuse ? { code: 4403, reason: "help ended" } : null),
		})(agent.url),
	);
	await expect.poll(agent.socket).toBeDefined();

	refuse = true;
	expect(await closed).toEqual({ code: 4403, reason: "help ended" });
	await done();
	await expect
		.poll(() => agent.closes)
		.toEqual([{ code: 1000, reason: "terminal ended" }]);
});

test("the terminal pipe's registered end closes both sides once, and is undone on close", async () => {
	const agent = await fakeAgent(true);
	let end: ((code: number, reason: string) => void) | null = null;
	let undone = 0;
	const { closed, done } = await browserOn(
		terminalPipe({
			register: (handle) => {
				end = handle;
				return () => {
					undone += 1;
				};
			},
		})(agent.url),
	);
	await expect.poll(agent.socket).toBeDefined();

	const endNow = end as unknown as (code: number, reason: string) => void;
	endNow(4000, "helper removed");
	endNow(4001, "again");
	expect(await closed).toEqual({ code: 4000, reason: "helper removed" });
	await done();
	await expect
		.poll(() => agent.closes)
		.toEqual([{ code: 1000, reason: "terminal ended" }]);
	expect(undone).toBe(1);
});

/**
 * A helper's terminal closes once its access has gone unconfirmed for 2
 * seconds, whether the check fails or never answers (SPEC.md §5.3, ADR 0088).
 */
const stalledChecks: Record<string, () => Promise<null>> = {
	rejects: async () => {
		throw new Error("database down");
	},
	"answers too late": () =>
		new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
	"never answers": () => new Promise(() => {}),
};

for (const [name, check] of Object.entries(stalledChecks)) {
	test(`a helper terminal closes both sides within 2 seconds when stillAllowed ${name}`, async () => {
		const agent = await fakeAgent(true);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
		let calls = 0;
		const { browser, closed, done } = await browserOn(
			terminalPipe({
				stillAllowed: () => {
					calls += 1;
					return check();
				},
			})(agent.url),
		);
		await expect.poll(agent.socket).toBeDefined();
		let browserEnd: AgentEnd | null = null;
		void closed.then((end) => {
			browserEnd = end;
		});

		await vi.advanceTimersByTimeAsync(1000);
		await roundTrip(browser);
		expect(browserEnd).toBeNull();
		await vi.advanceTimersByTimeAsync(1000);
		expect(await closed).toEqual({ code: 1011, reason: "access cannot be checked" });
		await done();
		await expect
			.poll(() => agent.closes)
			.toEqual([{ code: 1000, reason: "terminal ended" }]);
		expect(calls).toBe(1);
	});
}

test("a helper terminal whose check answers after the deadline stays closed", async () => {
	const agent = await fakeAgent(true);
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
	let answer: ((value: null) => void) | null = null;
	const { closed, done } = await browserOn(
		terminalPipe({
			stillAllowed: () =>
				new Promise((resolve) => {
					answer = resolve;
				}),
		})(agent.url),
	);
	await expect.poll(agent.socket).toBeDefined();
	await vi.advanceTimersByTimeAsync(2000);
	await closed;
	await done();
	// The agent hears its close on its own connection, which can lag the browser's.
	await expect
		.poll(() => agent.closes)
		.toEqual([{ code: 1000, reason: "terminal ended" }]);

	(answer as unknown as (value: null) => void)(null);
	await vi.advanceTimersByTimeAsync(3000);
	expect(agent.closes).toEqual([{ code: 1000, reason: "terminal ended" }]);
	expect(agent.socket()?.readyState).not.toBe(WebSocketClient.OPEN);
});

test("an owner's terminal stays open while its session check fails", async () => {
	const agent = await fakeAgent(true);
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
	const { browser } = await browserOn(terminalPipe()(agent.url));
	await expect.poll(agent.socket).toBeDefined();

	session.fails = true;
	await vi.advanceTimersByTimeAsync(5000);
	browser.send(`{"type":"input","data":"x"}`);
	await expect.poll(() => agent.received.length).toBe(1);
	expect(browser.readyState).toBe(WebSocketClient.OPEN);
	expect(agent.closes).toEqual([]);
});

test("a helper terminal stays open while its access checks take over a second", async () => {
	const agent = await fakeAgent(true);
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
	// The first check answers fast; every later one takes 1.2 seconds.
	const pending: Array<{ answerAt: number; answer: (value: null) => void }> = [];
	let calls = 0;
	const { browser } = await browserOn(
		terminalPipe({
			stillAllowed: () =>
				new Promise((resolve) => {
					calls += 1;
					pending.push({
						answerAt: performance.now() + (calls === 1 ? 100 : 1200),
						answer: resolve,
					});
				}),
		})(agent.url),
	);
	await expect.poll(agent.socket).toBeDefined();

	for (let step = 0; step < 90; step += 1) {
		await vi.advanceTimersByTimeAsync(100);
		for (const check of pending.splice(0)) {
			if (check.answerAt <= performance.now()) check.answer(null);
			else pending.push(check);
		}
		await vi.advanceTimersByTimeAsync(0);
	}
	expect(calls).toBeGreaterThan(3);
	expect(browser.readyState).toBe(WebSocketClient.OPEN);
	expect(agent.closes).toEqual([]);
});

test("an owner's terminal is closed by a later check when the first one hangs", async () => {
	const agent = await fakeAgent(true);
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
	const { closed } = await browserOn(terminalPipe()(agent.url));
	await expect.poll(agent.socket).toBeDefined();

	session.hangNext = true;
	await vi.advanceTimersByTimeAsync(1000);
	session.open = false;
	await vi.advanceTimersByTimeAsync(2000);
	expect(await closed).toEqual({ code: 4401, reason: "session revoked" });
});

test("an owner's terminal keeps at most two session checks in flight while the database hangs", async () => {
	const agent = await fakeAgent(true);
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
	const { closed } = await browserOn(terminalPipe()(agent.url));
	await expect.poll(agent.socket).toBeDefined();

	session.hangAll = true;
	await vi.advanceTimersByTimeAsync(10_000);
	expect(session.started).toBe(2);

	// The database answers: the second check, which sees the revocation, lands.
	session.release[1]?.(null);
	await vi.advanceTimersByTimeAsync(0);
	expect(await closed).toEqual({ code: 4401, reason: "session revoked" });
});
