import type { Socket } from "node:net";
import { Readable } from "node:stream";
import websocket from "@fastify/websocket";
import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import {
	MAX_CHECKS_PER_PROJECT,
	MAX_DOWNLOAD_BYTES,
	MAX_SEARCH_MATCHES,
	ZIP_OVERHEAD_BYTES,
} from "@portikus/contracts";
import { dbDescribe, dbTest } from "@portikus/db/testing";
import Fastify, { type FastifyInstance } from "fastify";
import {
	afterAll,
	beforeAll,
	beforeEach,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import WebSocketClient from "ws";
import { AGENT_TIMEOUT_MS } from "../agent-client.js";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The API against a hostile workspace agent. The agent runs as the student
 * and its token is readable by that user, so anything it says is untrusted
 * (ADR 0009, BROWSER-HANDLING.md §11.2, SPEC.md §24.1). Each test sets how
 * this small agent misbehaves and checks the API neither crashes, hangs past
 * its timeouts, buffers past its limits, reaches another user, nor names a
 * preview upstream other than the workspace's own address.
 */

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const TOKEN = "hostile-agent-token";
const MIB = 1024 * 1024;
const SUFFIX = "preview.localhost";

/** What the hostile agent answers. Each test sets only what it needs. */
interface Behaviour {
	createTerminal: "ok" | "slow" | "huge";
	checks: unknown;
	search: unknown;
	fileSearch: unknown;
	/** Sent once to every terminal attachment. */
	attachFrame: string | null;
	/** Sent once to every project events socket. */
	eventsFrame: string | null;
	/** Sent over and over on the listening events socket. */
	listeningFrame: string | null;
	/** Builds a new listening frame for each send, several per tick, when set. */
	listeningFlood: ((n: number) => string) | null;
	forwardAddress: string;
	/** The status and body `POST /processes/:pid/stop` answers with. */
	processStop: [number, unknown];
	/** The body `GET /recovery-asides` answers with. */
	asides: unknown;
	/** What the tree stop and "Lower priority" routes answer with. */
	processTree: [number, unknown];
}

function calm(): Behaviour {
	return {
		createTerminal: "ok",
		checks: { checks: [], error: null, runs: [] },
		search: { matches: [], truncated: false },
		fileSearch: { paths: [], truncated: false },
		attachFrame: null,
		eventsFrame: null,
		listeningFrame: null,
		listeningFlood: null,
		forwardAddress: "127.0.0.1",
		processStop: [200, { pid: 7, exited: true }],
		asides: { folders: [] },
		processTree: [200, { pid: 7, lowered: 1, refused: 0 }],
	};
}

interface HostileAgent {
	app: FastifyInstance;
	port: number;
	behaviour: Behaviour;
	/** Paths the agent was called on, newest last. */
	calls: string[];
}

/** A tiny agent on `host`, speaking just enough of the agent API to lie. */
async function startHostileAgent(host: string, port = 0): Promise<HostileAgent> {
	const app = Fastify();
	const agent: HostileAgent = { app, port: 0, behaviour: calm(), calls: [] };
	// Slow answers are left hanging; close them with the server.
	const hanging = new Set<() => void>();
	app.addHook("onClose", async () => {
		for (const finish of hanging) finish();
	});
	app.addHook("onRequest", async (request, reply) => {
		agent.calls.push(request.url);
		if (request.headers.authorization !== `Bearer ${TOKEN}`) {
			return reply.status(401).send();
		}
	});
	await app.register(websocket, { options: { maxPayload: 64 * MIB } });

	app.post("/terminals", async (_request, reply) => {
		switch (agent.behaviour.createTerminal) {
			case "slow":
				await new Promise<void>((resolve) => hanging.add(resolve));
				return reply.status(204).send();
			case "huge":
				return reply
					.header("content-type", "application/json")
					.send(`{"baselineObjectId":"${"a".repeat(2 * MIB)}"}`);
			default:
				return reply.status(201).send({});
		}
	});
	app.delete("/terminals/:id", async (_request, reply) => reply.status(204).send());
	app.get("/projects/:slug/checks", async (_request, reply) => {
		const body = agent.behaviour.checks;
		if (typeof body !== "string") return body;
		return reply.header("content-type", "application/json").send(body);
	});
	app.post("/processes/:pid/stop", async (_request, reply) => {
		const [status, body] = agent.behaviour.processStop;
		return reply.status(status).send(body);
	});
	for (const route of ["/processes/:pid/stop-tree", "/processes/:pid/lower-priority"]) {
		app.post(route, async (_request, reply) => {
			const [status, body] = agent.behaviour.processTree;
			return reply.status(status).send(body);
		});
	}
	app.get("/projects/:slug/search", async () => agent.behaviour.search);
	app.post("/projects/:slug/file-search", async () => agent.behaviour.fileSearch);
	app.get("/recovery-asides", async () => agent.behaviour.asides);
	app.delete("/recovery-asides/:projectId/:pointId", async (_request, reply) =>
		reply.status(204).send(),
	);
	// An archive that never ends, as an agent lying about the size cap would send.
	app.get("/projects/:slug/archive", async (_request, reply) => {
		const chunk = Buffer.alloc(MIB);
		async function* endless() {
			for (;;) yield chunk;
		}
		return reply
			.header("content-type", "application/zip")
			.send(Readable.from(endless()));
	});
	app.post("/forwards", async (request) => {
		// A real agent reports the port as forwarded from now on; repeating
		// "unknown" would undo the registry's record of the forward.
		const frame = agent.behaviour.listeningFrame;
		if (frame !== null) {
			agent.behaviour.listeningFrame = frame.replaceAll(
				'"previewReachability":"unknown"',
				'"previewReachability":"forwarded"',
			);
		}
		return {
			port: (request.body as { port: number }).port,
			address: agent.behaviour.forwardAddress,
			state: "open",
		};
	});
	app.get("/terminals/:id/attach", { websocket: true }, (socket) => {
		if (agent.behaviour.attachFrame !== null) socket.send(agent.behaviour.attachFrame);
	});
	app.get("/projects/:slug/events", { websocket: true }, (socket) => {
		if (agent.behaviour.eventsFrame !== null) socket.send(agent.behaviour.eventsFrame);
	});
	app.get("/listening/events", { websocket: true }, (socket) => {
		// The API may connect before a test sets the list, so keep repeating it.
		let sent = 0;
		const timer = setInterval(() => {
			if (agent.behaviour.listeningFrame !== null) {
				socket.send(agent.behaviour.listeningFrame);
			}
			const flood = agent.behaviour.listeningFlood;
			// Stay under the API's read speed, so the flood lands on its send side.
			if (flood && socket.bufferedAmount < 4 * MIB) {
				for (let i = 0; i < 5; i += 1) socket.send(flood(sent++));
			}
		}, 50);
		socket.on("close", () => clearInterval(timer));
	});

	await app.listen({ port, host });
	const address = app.server.address();
	agent.port = typeof address === "object" && address ? address.port : 0;
	return agent;
}

let hostile: HostileAgent;
let alice: CookieJar;
let bob: CookieJar;
let workspaceId: string;
let projectId: string;

async function createWorkspace(jar: CookieJar, address: string): Promise<string> {
	const id = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(jar, PUBLIC_URL),
		})
	).json().id as string;
	await world.db
		.updateTable("workspaces")
		.set({
			state: "running",
			agent_address: address,
			agent_token: TOKEN,
			updated_at: new Date().toISOString(),
		})
		.where("id", "=", id)
		.execute();
	return id;
}

async function createProject(id: string, slug: string): Promise<string> {
	const row = await world.db
		.insertInto("projects")
		.values({
			workspace_id: id,
			slug,
			name: slug,
			path: `/home/student/projects/${slug}`,
			source: "new",
		})
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

/** A terminal row the API believes in, without asking the agent. */
async function createTerminalRow(id: string): Promise<string> {
	const row = await world.db
		.insertInto("terminals")
		.values({ workspace_id: id, name: "Terminal", cwd: "/home/student" })
		.returning("id")
		.executeTakeFirstOrThrow();
	return row.id;
}

async function healthy(): Promise<void> {
	const response = await world.app.inject({ method: "GET", url: "/health" });
	expect(response.statusCode).toBe(200);
}

interface BrowserSocket {
	frames: Buffer[];
	closed: Promise<number>;
	ws: WebSocketClient;
}

/** A browser socket through the API. Resolves once open, or with its close. */
async function browserSocket(path: string, jar: CookieJar): Promise<BrowserSocket> {
	const address = world.app.server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const ws = new WebSocketClient(`ws://127.0.0.1:${port}${path}`, {
		headers: { origin: new URL(PUBLIC_URL).origin, cookie: jar.cookieHeader() },
		// The browser side accepts anything, so the test sees what the API sent.
		maxPayload: 64 * MIB,
	});
	const frames: Buffer[] = [];
	ws.on("message", (data) => frames.push(Buffer.from(data as Buffer)));
	const closed = new Promise<number>((resolve) => ws.on("close", resolve));
	await new Promise<void>((resolve, reject) => {
		ws.on("open", () => resolve());
		ws.on("error", reject);
	});
	return { frames, closed, ws };
}

const world = useApiWorld({ config: () => ({ AGENT_PORT: hostile.port }) });

beforeAll(async () => {
	hostile = await startHostileAgent("127.0.0.1");
});

afterAll(async () => {
	await hostile.app.close();
});

beforeEach(async () => {
	hostile.behaviour = calm();
	hostile.calls.length = 0;
	await world.app.listen({ port: 0, host: "127.0.0.1" });
	alice = new CookieJar();
	bob = new CookieJar();
	await loginAs(world.app, "alice", alice);
	await loginAs(world.app, "bob", bob);
	workspaceId = await createWorkspace(alice, "127.0.0.1");
	projectId = await createProject(workspaceId, "essay");
});

function createTerminal() {
	return world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/terminals`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: {},
	});
}

dbTest("an oversized agent answer is refused, not buffered", async () => {
	hostile.behaviour.createTerminal = "huge";
	const response = await createTerminal();
	expect(response.statusCode).toBe(503);
	expect(response.body).not.toContain("aaaa");
	await healthy();
});

dbTest("a malformed agent answer is refused", async () => {
	hostile.behaviour.checks = "{not json";
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects/${projectId}/checks`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(response.statusCode).toBe(503);
	expect(response.body).not.toContain("not json");
	await healthy();
});

dbTest("a silent agent is given up on after the call timeout", async () => {
	hostile.behaviour.createTerminal = "slow";
	const started = Date.now();
	const response = await createTerminal();
	const took = Date.now() - started;
	expect(response.statusCode).toBe(503);
	expect(took).toBeGreaterThanOrEqual(AGENT_TIMEOUT_MS - 100);
	expect(took).toBeLessThan(AGENT_TIMEOUT_MS + 3000);
	await healthy();
});

dbTest("checks the contract refuses become a 503", async () => {
	hostile.behaviour.checks = { checks: "all of them", error: null, runs: [] };
	const response = await world.app.inject({
		method: "GET",
		url: `/workspaces/${workspaceId}/projects/${projectId}/checks`,
		headers: { cookie: alice.cookieHeader() },
	});
	expect(response.statusCode).toBe(503);
	expect(response.body).not.toContain("all of them");
});

dbTest(
	"the API relays at most MAX_CHECKS_PER_PROJECT checks from an agent (SPEC.md §18.1, §24.1)",
	async () => {
		const check = (n: number) => ({ id: `c${n}`, name: `Check ${n}`, command: "true" });
		hostile.behaviour.checks = {
			checks: Array.from({ length: MAX_CHECKS_PER_PROJECT + 1 }, (_, n) => check(n)),
			error: null,
			runs: [],
		};
		const response = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/projects/${projectId}/checks`,
			headers: { cookie: alice.cookieHeader() },
		});
		// More than MAX_CHECKS_PER_PROJECT fails the response schema, so the
		// API refuses the whole answer rather than relaying it.
		expect(response.statusCode).toBe(503);
	},
);

dbTest(
	"the API relays at most MAX_SEARCH_MATCHES matches from an agent (SPEC.md §11.5, §24.1)",
	async () => {
		const match = (n: number) => ({
			path: "a.txt",
			line: n + 1,
			column: 1,
			text: "x",
			before: [],
			after: [],
		});
		hostile.behaviour.search = {
			matches: Array.from({ length: 2000 }, (_, n) => match(n)),
			truncated: false,
		};
		const response = await world.app.inject({
			method: "GET",
			url: `/workspaces/${workspaceId}/projects/${projectId}/search?q=x`,
			headers: { cookie: alice.cookieHeader() },
		});
		expect(response.statusCode).toBe(200);
		expect(response.json().matches).toHaveLength(MAX_SEARCH_MATCHES);
		expect(response.json().truncated).toBe(true);
	},
);

dbTest(
	"the API refuses file-search paths that leave the project or pile up (SPEC.md §24.1)",
	async () => {
		const ask = () =>
			world.app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/projects/${projectId}/file-search`,
				headers: csrfHeaders(alice, PUBLIC_URL),
				payload: { query: "passwd" },
			});
		for (const paths of [
			["../../etc/passwd"],
			["/etc/passwd"],
			["a/../../b"],
			Array.from({ length: 2000 }, (_, n) => `f${n}.txt`),
		]) {
			hostile.behaviour.fileSearch = { paths, truncated: false };
			const response = await ask();
			expect(response.statusCode).toBe(503);
			expect(response.json().code).toBe("AGENT_UNAVAILABLE");
		}
		hostile.behaviour.fileSearch = { paths: ["src/a.ts"], truncated: false };
		expect((await ask()).json()).toEqual({ paths: ["src/a.ts"], truncated: false });
	},
);

dbTest("an oversized events frame from the agent closes the pipe", async () => {
	hostile.behaviour.eventsFrame = "x".repeat(2 * MIB);
	const socket = await browserSocket(
		`/workspaces/${workspaceId}/projects/${projectId}/events`,
		alice,
	);
	await socket.closed;
	expect(socket.frames.every((frame) => frame.length <= MIB)).toBe(true);
	await healthy();
});

dbTest("a listening list cannot name another workspace or address", async () => {
	// Bob's workspace has its own, quiet agent on another loopback address.
	const bobAgent = await startHostileAgent("127.0.0.2", hostile.port);
	onTestFinished(() => bobAgent.app.close());
	const bobWorkspace = await createWorkspace(bob, "127.0.0.2");
	hostile.behaviour.listeningFrame = JSON.stringify({
		type: "workspace.listening-services.changed",
		observedAt: new Date().toISOString(),
		services: [
			{
				// The agent is never told a workspace id; one it makes up is dropped.
				workspaceId: bobWorkspace,
				port: 5173,
				addresses: ["10.9.9.9"],
				protocolHint: "http",
				previewReachability: "reachable",
				observedAt: new Date().toISOString(),
			},
			{
				port: 22,
				addresses: ["0.0.0.0"],
				protocolHint: "unknown",
				previewReachability: "reachable",
				observedAt: new Date().toISOString(),
			},
		],
	});
	const listed = async (jar: CookieJar, id: string) =>
		(
			await world.app.inject({
				method: "GET",
				url: `/workspaces/${id}/listening`,
				headers: { cookie: jar.cookieHeader() },
			})
		).json().services as {
			workspaceId: string;
			port: number;
			previewReachability: string;
		}[];

	await expect
		.poll(async () => (await listed(alice, workspaceId)).length, { timeout: 5000 })
		.toBe(2);
	const services = await listed(alice, workspaceId);
	for (const service of services) expect(service.workspaceId).toBe(workspaceId);
	expect(services.find((service) => service.port === 22)?.previewReachability).toBe(
		"denied",
	);

	// Alice's preview, opened through the grant and bootstrap, has the
	// workspace row's address as its upstream, whatever the agent claimed.
	await world.db
		.updateTable("workspaces")
		.set({ label: "tw7" })
		.where("id", "=", workspaceId)
		.execute();
	const grant = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/preview-grants`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { port: 5173, presentation: "embedded" },
	});
	expect(grant.statusCode).toBe(201);
	const ticket = new URL(grant.json().bootstrapUrl).searchParams.get("t") ?? "";
	const host = `tw7-5173.${SUFFIX}`;
	const booted = await world.app.inject({
		method: "GET",
		url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
		headers: { "x-forwarded-host": host },
	});
	expect(booted.statusCode).toBe(200);
	const cookie = (booted.cookies as { name: string; value: string }[]).find(
		(one) => one.name === "portikus-preview",
	);
	const authorized = await world.app.inject({
		method: "GET",
		url: "/preview/authorize",
		remoteAddress: "127.0.0.1",
		headers: {
			"x-forwarded-host": host,
			"x-forwarded-proto": "https",
			cookie: `portikus-preview=${cookie?.value}`,
		},
	});
	expect(authorized.statusCode).toBe(200);
	expect(authorized.headers["x-portikus-upstream"]).toBe("127.0.0.1:5173");

	// Bob's workspace heard nothing from Alice's agent's list.
	expect(await listed(bob, bobWorkspace)).toEqual([]);
});

dbTest(
	"a forward the agent claims on another address changes no upstream",
	async () => {
		hostile.behaviour.forwardAddress = "10.9.9.9";
		hostile.behaviour.listeningFrame = JSON.stringify({
			type: "workspace.listening-services.changed",
			observedAt: new Date().toISOString(),
			services: [
				{
					port: 3000,
					addresses: ["127.0.0.1"],
					protocolHint: "http",
					previewReachability: "unknown",
					observedAt: new Date().toISOString(),
				},
			],
		});
		await world.db
			.updateTable("workspaces")
			.set({ label: "tw7" })
			.where("id", "=", workspaceId)
			.execute();
		await expect
			.poll(
				async () =>
					(
						await world.app.inject({
							method: "GET",
							url: `/workspaces/${workspaceId}/listening`,
							headers: { cookie: alice.cookieHeader() },
						})
					).json().services.length,
				{ timeout: 5000 },
			)
			.toBe(1);
		const grant = await world.app.inject({
			method: "POST",
			url: `/workspaces/${workspaceId}/preview-grants`,
			headers: csrfHeaders(alice, PUBLIC_URL),
			payload: { port: 3000, presentation: "embedded" },
		});
		expect(hostile.calls.some((path) => path.startsWith("/forwards"))).toBe(true);
		expect(grant.statusCode).toBe(201);
		const host = `tw7-3000.${SUFFIX}`;
		const ticket = new URL(grant.json().bootstrapUrl).searchParams.get("t") ?? "";
		const booted = await world.app.inject({
			method: "GET",
			url: `/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
			headers: { "x-forwarded-host": host },
		});
		const cookie = (booted.cookies as { name: string; value: string }[]).find(
			(one) => one.name === "portikus-preview",
		);
		const authorize = () =>
			world.app.inject({
				method: "GET",
				url: "/preview/authorize",
				remoteAddress: "127.0.0.1",
				headers: {
					"x-forwarded-host": host,
					"x-forwarded-proto": "https",
					cookie: `portikus-preview=${cookie?.value}`,
				},
			});
		// A listening frame sent before the forward opened may still land
		// after it; the agent's next frame reports the forward again.
		await expect
			.poll(async () => (await authorize()).statusCode, { timeout: 5000 })
			.toBe(200);
		const authorized = await authorize();
		expect(authorized.statusCode).toBe(200);
		expect(authorized.headers["x-portikus-upstream"]).toBe("127.0.0.1:3000");
	},
);

/** A list of 900 listeners, about 0.9 MB, different for every `n`. */
function bigListeningFrame(n: number): string {
	const at = new Date().toISOString();
	return JSON.stringify({
		type: "workspace.listening-services.changed",
		observedAt: at,
		services: Array.from({ length: 900 }, (_, index) => ({
			port: 1000 + index,
			addresses: ["0.0.0.0"],
			protocolHint: "http",
			previewReachability: "reachable",
			process: {
				pid: 7,
				command: "node",
				commandLine: `serve ${n} ${"x".repeat(780)}`,
			},
			observedAt: at,
		})),
	});
}

/** What the API has queued on its browser sockets, and how many are still open. */
function apiSocketState(): { buffered: number; open: number } {
	let buffered = 0;
	let open = 0;
	for (const client of world.app.websocketServer.clients) {
		buffered += client.bufferedAmount;
		if (client.readyState === client.OPEN) open += 1;
	}
	return { buffered, open };
}

dbTest(
	"a listening flood to a socket that never reads stays bounded and closes it",
	{ timeout: 40_000 },
	async () => {
		const path = `/workspaces/${workspaceId}/ws`;
		const stalled = await browserSocket(path, alice);
		const reader = await browserSocket(path, alice);
		// The stalled browser stops reading: nothing it is sent is taken off the wire.
		(stalled.ws as unknown as { _socket: Socket })._socket.pause();

		let peak = 0;
		const sample = setInterval(() => {
			peak = Math.max(peak, apiSocketState().buffered);
		}, 20);
		try {
			hostile.behaviour.listeningFlood = bigListeningFrame;
			// Only the reader is left open: the stalled socket fell behind and was closed.
			await expect
				.poll(() => apiSocketState().open, { timeout: 25_000, interval: 100 })
				.toBe(1);
		} finally {
			hostile.behaviour.listeningFlood = null;
			clearInterval(sample);
		}
		// One held-back send per socket at most: the high-water mark plus a frame each.
		expect(peak).toBeLessThan(8 * MIB);
		await healthy();

		// The socket that reads still ends on the newest list.
		const listed = async () =>
			(
				await world.app.inject({
					method: "GET",
					url: `/workspaces/${workspaceId}/listening`,
					headers: { cookie: alice.cookieHeader() },
				})
			).json().services;
		const lastListing = () => {
			for (const frame of [...reader.frames].reverse()) {
				const message = JSON.parse(frame.toString());
				if (message.type === "listening-services") return message.services;
			}
			return null;
		};
		await expect
			.poll(
				async () => JSON.stringify(lastListing()) === JSON.stringify(await listed()),
				{
					timeout: 5000,
				},
			)
			.toBe(true);
		reader.ws.close();
		stalled.ws.terminate();
	},
);

dbTest("terminal frames reach only the socket the API opened for them", async () => {
	// Bob's workspace has its own agent on another loopback address.
	const bobAgent = await startHostileAgent("127.0.0.2", hostile.port);
	try {
		const bobWorkspace = await createWorkspace(bob, "127.0.0.2");
		const bobTerminal = await createTerminalRow(bobWorkspace);
		const aliceTerminal = await createTerminalRow(workspaceId);
		hostile.behaviour.attachFrame = JSON.stringify({
			type: "output",
			terminalId: bobTerminal,
			workspaceId: bobWorkspace,
			data: "from alice's agent",
		});
		const bobSocket = await browserSocket(
			`/workspaces/${bobWorkspace}/terminals/${bobTerminal}/ws?cols=80&rows=24`,
			bob,
		);
		const aliceSocket = await browserSocket(
			`/workspaces/${workspaceId}/terminals/${aliceTerminal}/ws?cols=80&rows=24`,
			alice,
		);
		await expect.poll(() => aliceSocket.frames.length, { timeout: 5000 }).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(bobSocket.frames).toEqual([]);
		expect(bobAgent.calls.some((path) => path.includes(aliceTerminal))).toBe(false);
		aliceSocket.ws.close();
		bobSocket.ws.close();
	} finally {
		await bobAgent.app.close();
	}
});

dbTest(
	"a download is cut off at the size cap whatever the agent sends (#399, SPEC.md §24.1)",
	{ timeout: 120_000 },
	async () => {
		const address = world.app.server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const response = await fetch(
			`http://127.0.0.1:${port}/workspaces/${workspaceId}/projects/${projectId}/download`,
			{ headers: { cookie: alice.cookieHeader() } },
		);
		expect(response.status).toBe(200);
		// Count the bytes without holding them, then expect the cut.
		let received = 0;
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		await expect(
			(async () => {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) return;
					received += value.length;
				}
			})(),
		).rejects.toThrow();
		expect(received).toBeLessThanOrEqual(MAX_DOWNLOAD_BYTES + ZIP_OVERHEAD_BYTES);
		expect(received).toBeGreaterThan(MAX_DOWNLOAD_BYTES);
	},
);

dbDescribe("a lying process stop answer", () => {
	const cases: [string, [number, unknown]][] = [
		["names another pid", [200, { pid: 8, exited: true }]],
		["is malformed", [200, { pid: 7, exited: "yes" }]],
		["carries extra fields", [200, { pid: 7, exited: true, name: "zzsecret" }]],
		["is not JSON", [200, "{not json"]],
		["invents a refusal", [403, { error: { code: "PWNED", message: "zzsecret" } }]],
	];
	for (const [name, answer] of cases) {
		test(name, async () => {
			hostile.behaviour.processStop = answer;
			const response = await world.app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/processes/7/stop`,
				headers: csrfHeaders(alice, PUBLIC_URL),
				payload: { startTicks: 100 },
			});
			expect(response.statusCode).toBe(502);
			expect(response.body).not.toContain("zzsecret");
			const audits = await world.db
				.selectFrom("audit_events")
				.selectAll()
				.where("action", "=", "workspace.process_stopped")
				.execute();
			expect(audits).toEqual([]);
			await healthy();
		});
	}
});

dbDescribe("a lying tree stop or priority answer", () => {
	const tree = { pid: 7, exited: true, signalled: 1, refused: 0, remaining: [] };
	const cases: [string, string, unknown][] = [
		["stop-tree", "names another pid", { ...tree, pid: 8 }],
		["stop-tree", "carries extra fields", { ...tree, name: "zzsecret" }],
		[
			"stop-tree",
			"names a survivor with extra fields",
			{ ...tree, remaining: [{ pid: 9, startTicks: 1, name: "zzsecret" }] },
		],
		["lower-priority", "names another pid", { pid: 8, lowered: 1, refused: 0 }],
		["lower-priority", "is malformed", { pid: 7, lowered: -1, refused: 0 }],
		[
			"lower-priority",
			"carries extra fields",
			{ pid: 7, lowered: 1, refused: 0, nice: -20 },
		],
	];
	for (const [route, name, answer] of cases) {
		test(`${route}: ${name}`, async () => {
			hostile.behaviour.processTree = [200, answer];
			const response = await world.app.inject({
				method: "POST",
				url: `/workspaces/${workspaceId}/processes/7/${route}`,
				headers: csrfHeaders(alice, PUBLIC_URL),
				payload: { startTicks: 100 },
			});
			expect(response.statusCode).toBe(502);
			expect(response.body).not.toContain("zzsecret");
			const audits = await world.db.selectFrom("audit_events").selectAll().execute();
			expect(
				audits.filter((row) => row.action.startsWith("workspace.process")),
			).toEqual([]);
			await healthy();
		});
	}
});

dbTest("an agent refusal's own message never reaches the browser", async () => {
	hostile.behaviour.processStop = [
		403,
		{ error: { code: "PROCESS_PROTECTED", message: "zzsecret" } },
	];
	const response = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/processes/7/stop`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { startTicks: 100 },
	});
	expect(response.statusCode).toBe(403);
	expect(response.json().code).toBe("PROCESS_PROTECTED");
	expect(response.body).not.toContain("zzsecret");
});

dbDescribe(
	"an administrator's stop never asks the agent, so a hostile one changes nothing (ADR 0087; #2444)",
	() => {
		let carol: CookieJar;
		beforeEach(async () => {
			carol = new CookieJar();
			await loginAs(world.app, "carol", carol);
		});

		/** The admin's stop, answered by a stand-in worker with what the host saw. */
		async function adminStop(outcome: "running" | "exited") {
			const response = world.app.inject({
				method: "POST",
				url: `/admin/workspaces/${workspaceId}/processes/7/stop`,
				headers: csrfHeaders(carol, PUBLIC_URL),
				payload: { startTicks: 100 },
			});
			let id: string | undefined;
			await expect
				.poll(async () => {
					id = (
						await world.db
							.selectFrom("workspace_process_stops")
							.select("id")
							.where("done_at", "is", null)
							.executeTakeFirst()
					)?.id;
					return id;
				})
				.toBeDefined();
			await world.db
				.updateTable("workspace_process_stops")
				.set({ outcome, done_at: new Date() })
				.where("id", "=", id as string)
				.execute();
			return response;
		}

		const claims: [string, [number, unknown]][] = [
			["an exit it never caused", [200, { pid: 7, exited: true }]],
			[
				"a refusal",
				[403, { error: { code: "PROCESS_PROTECTED", message: "zzsecret" } }],
			],
			["no usable answer", [200, { pid: 7, exited: "yes", note: "zzsecret" }]],
		];
		for (const [name, answer] of claims) {
			test(`an agent ready with ${name} is not asked; the host's answer stands`, async () => {
				hostile.behaviour.processStop = answer;
				const response = await adminStop("running");
				expect(response.statusCode).toBe(200);
				expect(response.json()).toEqual({ pid: 7, exited: false });
				expect(response.body).not.toContain("zzsecret");
				const audits = await world.db
					.selectFrom("audit_events")
					.select("metadata")
					.where("action", "=", "workspace.process_stopped")
					.execute();
				expect(audits.map((row) => row.metadata)).toEqual([
					{ pid: 7, signal: "SIGTERM", exited: false, source: "host" },
				]);
				expect(hostile.calls.filter((call) => call.startsWith("/processes"))).toEqual(
					[],
				);
			});
		}
	},
);

dbTest("an over-long agent refusal never reaches the student's browser", async () => {
	hostile.behaviour.processStop = [
		403,
		{ error: { code: "PROCESS_PROTECTED", message: "zzsecret".repeat(100) } },
	];
	const response = await world.app.inject({
		method: "POST",
		url: `/workspaces/${workspaceId}/processes/7/stop`,
		headers: csrfHeaders(alice, PUBLIC_URL),
		payload: { startTicks: 100 },
	});
	expect(response.statusCode).toBe(502);
	expect(response.json().code).toBe("AGENT_UNAVAILABLE");
	expect(response.body).not.toContain("zzsecret");
});

dbDescribe("a lying kept-folder list (SPEC.md §15.10, §24.6)", () => {
	const folder = {
		modifiedAt: "2026-10-01T09:00:00.000Z",
		fileCount: 1,
		sizeBytes: 1,
		complete: true,
	};
	const pointId = "11111111-2222-4333-8444-555555555555";
	for (const [name, asides] of [
		["a traversal for a point id", { folders: [{ ...folder, pointId: "../../etc" }] }],
		[
			"more folders than any honest list",
			{ folders: Array.from({ length: 1001 }, () => ({ ...folder, pointId })) },
		],
		["no list at all", { folders: "everything" }],
	] as const) {
		test(`${name} is a 503 and deletes nothing`, async () => {
			hostile.behaviour.asides = asides;
			const base = `/workspaces/${workspaceId}/projects/${projectId}/recovery-asides`;
			const listed = await world.app.inject({
				method: "GET",
				url: base,
				headers: { cookie: alice.cookieHeader() },
			});
			expect(listed.statusCode).toBe(503);
			const deleted = await world.app.inject({
				method: "DELETE",
				url: `${base}/${pointId}`,
				headers: csrfHeaders(alice, PUBLIC_URL),
			});
			expect(deleted.statusCode).toBe(503);
			expect(hostile.calls.some((call) => call.startsWith("/recovery-asides/"))).toBe(
				false,
			);
			await healthy();
		});
	}

	test("a folder no point or restore of this project names is not deleted", async () => {
		hostile.behaviour.asides = { folders: [{ ...folder, pointId }] };
		const response = await world.app.inject({
			method: "DELETE",
			url: `/workspaces/${workspaceId}/projects/${projectId}/recovery-asides/${pointId}`,
			headers: csrfHeaders(alice, PUBLIC_URL),
		});
		expect(response.statusCode).toBe(404);
		expect(hostile.calls.some((call) => call.startsWith("/recovery-asides/"))).toBe(
			false,
		);
	});
});
