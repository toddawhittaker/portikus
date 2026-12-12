import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import type { WebSocket as ServerSocket } from "@fastify/websocket";
import type { Database } from "@portikus/db";
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import { afterEach, expect, test, vi } from "vitest";
import WebSocketClient, { WebSocketServer } from "ws";
import type { AgentClient } from "../agent-client.js";
import { pipeMessages } from "./message-pipe.js";
import { agentSocketFailure } from "./socket-relay.js";
import { pipeTerminal } from "./terminal-pipe.js";

vi.mock("@portikus/auth", () => ({
	loadSession: async () => ({}),
	sessionGate: () => null,
}));

/**
 * What a student-controlled agent can push through the two relay pipes
 * (SPEC.md §24.1, §24.13): its close reasons and handshake bytes never reach
 * the browser or a log line (STACK.md §15, ADR 0012), and a slow handshake
 * cannot be used to pile frames up in the API.
 */

const SENTINEL = "AGENT-SENTINEL-4d2e";
const db = {} as Kysely<Database>;

const closers: Array<() => Promise<void>> = [];
const clients: WebSocketClient[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const client of clients.splice(0)) client.terminate();
	for (const close of closers.splice(0)) await close();
});

function portOf(server: { address(): unknown }): number {
	return (server.address() as AddressInfo).port;
}

function listenWs(server: WebSocketServer): Promise<number> {
	closers.push(async () => {
		for (const client of server.clients) client.terminate();
		await new Promise((resolve) => server.close(resolve));
	});
	return new Promise((resolve) =>
		server.on("listening", () => resolve(portOf(server))),
	);
}

function listenRaw(server: HttpServer | NetServer): Promise<number> {
	closers.push(async () => {
		if ("closeAllConnections" in server) server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve(portOf(server))),
	);
}

/** An agent that accepts the socket and closes it at once with `reason`. */
async function closingAgent(code: number, reason: string): Promise<string> {
	const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	server.on("connection", (ws) => ws.close(code, reason));
	return `ws://127.0.0.1:${await listenWs(server)}/agent`;
}

/** An agent whose answer to the upgrade is a malformed HTTP reply. */
async function garbledAgent(): Promise<string> {
	const server = createNetServer((socket) => {
		socket.once("data", () =>
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nX-Leak: ${SENTINEL}\u0001\r\n\r\n`,
			),
		);
	});
	return `ws://127.0.0.1:${await listenRaw(server)}/agent`;
}

/**
 * An agent that answers the upgrade only once `open` is called, and records
 * every frame it is sent.
 */
async function slowAgent() {
	const wss = new WebSocketServer({ noServer: true });
	const received: string[] = [];
	const held: Array<() => void> = [];
	const sockets: Array<{ destroy(): void }> = [];
	const server = createHttpServer();
	server.on("upgrade", (request, socket, head) => {
		sockets.push(socket);
		held.push(() =>
			wss.handleUpgrade(request, socket, head, (ws) => {
				ws.on("message", (data) => received.push(data.toString()));
			}),
		);
	});
	closers.push(async () => {
		for (const client of wss.clients) client.terminate();
		for (const socket of sockets) socket.destroy();
	});
	const port = await listenRaw(server);
	return {
		url: `ws://127.0.0.1:${port}/agent`,
		received,
		open: () => {
			for (const answer of held.splice(0)) answer();
		},
		upgradeArrived: () => held.length > 0,
	};
}

type Pipe = (
	url: string,
	log: FastifyBaseLogger,
) => (socket: ServerSocket) => Promise<void>;

const terminalPipe: Pipe = (url, log) => (socket) =>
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
		presence: false,
	});

const pipes: Record<string, Pipe> = {
	"the message pipe": (url, log) => (socket) =>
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
			closeReason: () => "closed",
			failureMessage: "agent socket failed",
		}),
	"the terminal pipe": terminalPipe,
};

/** A ping answered: the API has read every frame the browser sent before it. */
function roundTrip(browser: WebSocketClient): Promise<unknown> {
	const pong = new Promise((resolve) => browser.once("pong", resolve));
	browser.ping();
	return pong;
}

/** A browser on the API's side of `pipe`, and the API's socket for it. */
async function browserOn(pipe: (socket: ServerSocket) => Promise<void>) {
	const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
	const apiSockets: WebSocketClient[] = [];
	server.on("connection", (ws) => {
		apiSockets.push(ws);
		void pipe(ws as unknown as ServerSocket).catch(() => {});
	});
	const browser = new WebSocketClient(`ws://127.0.0.1:${await listenWs(server)}/`);
	clients.push(browser);
	const closed = new Promise<{ code: number; reason: string }>((resolve) =>
		browser.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
	);
	await new Promise((resolve) => browser.once("open", resolve));
	return { browser, closed, apiSocket: () => apiSockets[0] as WebSocketClient };
}

test.each([1000, 1008, 1011, 4000])(
	"the terminal pipe never relays the agent's close reason (code %i)",
	async (code) => {
		const { logger } = collectingLogger();
		const url = await closingAgent(code, `${SENTINEL} secret`);
		const { closed } = await browserOn(terminalPipe(url, logger));
		const outcome = await closed;
		expect(outcome.code).toBe(code);
		expect(outcome.reason).not.toContain(SENTINEL);
		expect(outcome.reason).not.toBe("");
	},
);

for (const [name, makePipe] of Object.entries(pipes)) {
	test(`${name} logs a fixed failure class, never the agent's handshake bytes`, async () => {
		const { logger, lines } = collectingLogger("debug");
		const url = await garbledAgent();
		const { closed } = await browserOn(makePipe(url, logger));
		const outcome = await closed;
		expect(outcome.reason).not.toContain(SENTINEL);

		const failed = lines.find((line) =>
			String(line.msg).endsWith("agent socket failed"),
		);
		expect(failed?.failure).toBe("malformed handshake");
		expect(failed?.workspaceId).toBe("w1");
		const text = JSON.stringify(lines);
		expect(text).not.toContain(SENTINEL);
		expect(text).not.toContain("rawPacket");
		// The bytes as pino would write a Buffer, too.
		expect(text).not.toContain(Buffer.from(SENTINEL).toJSON().data.join(","));
	});

	test(`${name} drops empty frames sent before a slow handshake`, async () => {
		const { logger } = collectingLogger();
		const agent = await slowAgent();
		const { browser } = await browserOn(makePipe(agent.url, logger));
		await expect.poll(agent.upgradeArrived).toBe(true);
		for (let i = 0; i < 1000; i += 1) browser.send("");
		browser.send("hello");
		await roundTrip(browser);

		agent.open();
		await expect.poll(() => agent.received).toEqual(["hello"]);
		expect(browser.readyState).toBe(WebSocketClient.OPEN);
	});

	test(`${name} ends a browser that queues too many tiny frames before the handshake`, async () => {
		const { logger } = collectingLogger();
		const agent = await slowAgent();
		const { browser, closed } = await browserOn(makePipe(agent.url, logger));
		await expect.poll(agent.upgradeArrived).toBe(true);
		for (let i = 0; i < 300; i += 1) browser.send("k");

		const outcome = await closed;
		expect(outcome.code).toBe(1009);
		agent.open();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(agent.received).toEqual([]);
	});

	test(`${name} accepts 256 tiny frames before the handshake and delivers them in order`, async () => {
		const { logger } = collectingLogger();
		const agent = await slowAgent();
		const { browser } = await browserOn(makePipe(agent.url, logger));
		await expect.poll(agent.upgradeArrived).toBe(true);
		const sent = Array.from(
			{ length: 256 },
			(_, i) => `{"type":"input","data":"${i}"}`,
		);
		for (const frame of sent) browser.send(frame);
		await roundTrip(browser);

		agent.open();
		await expect.poll(() => agent.received.length).toBe(256);
		expect(agent.received).toEqual(sent);
		expect(browser.readyState).toBe(WebSocketClient.OPEN);
	});

	test(`${name} applies backpressure to the browser once the startup queue is flushed`, async () => {
		const { logger } = collectingLogger();
		const agent = await slowAgent();
		const { browser, apiSocket } = await browserOn(makePipe(agent.url, logger));
		await expect.poll(agent.upgradeArrived).toBe(true);
		browser.send("one");
		browser.send("two");
		await roundTrip(browser);

		// Every socket now reports a backed-up send buffer, so the regular
		// check must pause the browser as soon as the queue reaches the agent.
		vi.spyOn(WebSocketClient.prototype, "bufferedAmount", "get").mockReturnValue(
			64 * 1024 * 1024,
		);
		agent.open();
		await expect.poll(() => agent.received.length).toBe(2);
		await expect.poll(() => apiSocket().isPaused).toBe(true);
	});
}

test.each([
	["HPE_INVALID_HEADER_TOKEN", "malformed handshake"],
	["WS_ERR_UNSUPPORTED_MESSAGE_LENGTH", "frame too large"],
	["WS_ERR_INVALID_CLOSE_CODE", "protocol error"],
	["ECONNREFUSED", "connection refused"],
	["ECONNRESET", "connection reset"],
	[`${SENTINEL}`, "other"],
	[undefined, "other"],
])("an agent socket error with code %s is logged as %s", (code, failure) => {
	const error = Object.assign(new Error(SENTINEL), { code });
	expect(agentSocketFailure(error)).toBe(failure);
});
