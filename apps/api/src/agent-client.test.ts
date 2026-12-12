import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { AGENT_JSON_LIMIT_BYTES } from "@portikus/agent-client";
import { MAX_DIFF_REPLY_BYTES } from "@portikus/contracts";
import { afterEach, expect, test, vi } from "vitest";
import {
	AGENT_DOWNLOAD_HEADERS_TIMEOUT_MS,
	AGENT_ERROR_BODY_LIMIT_BYTES,
	AGENT_ERROR_BODY_TIMEOUT_MS,
	AGENT_PROBE_TIMEOUT_MS,
	AGENT_TIMEOUT_MS,
	AgentCallError,
	AgentClient,
	AgentStreamError,
	readAgentError,
	readBounded,
	readBoundedJson,
	readJson,
} from "./agent-client.js";

/**
 * The agent lives inside the student's container, so the API must survive a
 * misbehaving one: an endless body and a connection that never answers
 * (SPEC.md §24.6, ADR 0009).
 */

let server: Server | undefined;

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
	server = undefined;
});

/**
 * Records the budget in milliseconds each call asks `AbortSignal.timeout` for.
 * That budget is a native timer which fake timers cannot move, so the tests
 * below check the number the client asked for and use fake timers only for the
 * upstream server's own delay.
 */
function recordBudgets(): number[] {
	const budgets: number[] = [];
	const real = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
		budgets.push(ms);
		return real(ms);
	});
	return budgets;
}

async function startUpstream(
	handler: Parameters<typeof createServer>[1],
): Promise<number> {
	server = createServer(handler);
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}

test("createTerminal reads the baseline ids and refuses a bad one", async () => {
	const sha = "a".repeat(40);
	let body = "";
	const port = await startUpstream((request, response) => {
		request.on("data", (chunk) => {
			body += String(chunk);
		});
		request.on("end", () => {
			response.writeHead(201, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					id: "ignored",
					baselineObjectId: sha,
					baselineHead: null,
				}),
			);
		});
	});
	const client = new AgentClient("127.0.0.1", port, "token");
	await expect(
		client.createTerminal({
			id: "550e8400-e29b-41d4-a716-446655440000",
			cwd: "/home/student",
			theme: "dark",
			timezone: "America/New_York",
			agent: "codex",
		}),
	).resolves.toEqual({ baselineObjectId: sha, baselineHead: null });
	expect(JSON.parse(body).agent).toBe("codex");

	await new Promise<void>((resolve) => server?.close(() => resolve()));
	const badPort = await startUpstream((_request, response) => {
		response.writeHead(201, { "content-type": "application/json" });
		response.end(JSON.stringify({ baselineObjectId: 4, baselineHead: null }));
	});
	const bad = new AgentClient("127.0.0.1", badPort, "token");
	const error = await bad
		.createTerminal({
			id: "550e8400-e29b-41d4-a716-446655440000",
			cwd: "/home/student",
			theme: "dark",
			timezone: "America/New_York",
		})
		.catch((caught) => caught);
	expect(error).toBeInstanceOf(AgentCallError);
});

test("setLogLevel puts the level on /log-level behind the bearer token", async () => {
	const seen: { method?: string; url?: string; auth?: string; body: string } = {
		body: "",
	};
	const port = await startUpstream((request, response) => {
		seen.method = request.method;
		seen.url = request.url;
		seen.auth = request.headers.authorization;
		request.on("data", (chunk) => {
			seen.body += String(chunk);
		});
		request.on("end", () => {
			response.writeHead(204);
			response.end();
		});
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	await expect(client.setLogLevel("debug")).resolves.toBeUndefined();
	expect(seen.method).toBe("PUT");
	expect(seen.url).toBe("/log-level");
	expect(seen.auth).toBe("Bearer token");
	expect(JSON.parse(seen.body)).toEqual({ level: "debug" });
});

test("a JSON body past the cap is refused instead of buffered", async () => {
	const chunk = "x".repeat(64 * 1024);
	const port = await startUpstream((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		// Write forever; the client must stop reading well before this ends.
		const pump = () => {
			while (response.write(chunk)) {
				if (response.writableEnded) return;
			}
			response.once("drain", pump);
		};
		pump();
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	const error = await client.listProjects().catch((caught) => caught);
	expect(error).toBeInstanceOf(AgentCallError);
	expect((error as AgentCallError).code).toBe("AGENT_UNAVAILABLE");
	expect((error as AgentCallError).message).toBe("agent response too large");
});

test("an error body past the cap on the download path is refused too", async () => {
	const chunk = "y".repeat(64 * 1024);
	const port = await startUpstream((_request, response) => {
		response.writeHead(500, { "content-type": "application/json" });
		const pump = () => {
			while (response.write(chunk)) {
				if (response.writableEnded) return;
			}
			response.once("drain", pump);
		};
		pump();
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	const error = await client.downloadProject("alpha").catch((caught) => caught);
	expect(error).toBeInstanceOf(AgentCallError);
	expect((error as AgentCallError).message).toBe("agent response too large");
});

test("a download whose headers never arrive gives up", async () => {
	const port = await startUpstream(() => {
		// Never write a status line, so the client waits on headers.
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	// The header budget is an ordinary setTimeout, so fake timers can move it.
	vi.useFakeTimers();
	const pending = client.downloadProject("alpha").catch((caught) => caught);
	await vi.advanceTimersByTimeAsync(AGENT_DOWNLOAD_HEADERS_TIMEOUT_MS);
	vi.useRealTimers();
	const error = await pending;
	expect(error).toBeInstanceOf(AgentCallError);
	expect((error as AgentCallError).code).toBe("AGENT_UNAVAILABLE");
}, 20_000);

test("a download whose zip takes longer than five seconds still arrives", async () => {
	let requestArrived: () => void = () => undefined;
	const arrived = new Promise<void>((resolve) => {
		requestArrived = resolve;
	});
	const port = await startUpstream((_request, response) => {
		// The agent zips before it sends headers; this one takes six seconds.
		setTimeout(() => {
			response.writeHead(200, { "content-type": "application/zip" });
			response.end("zip");
		}, 6000);
		requestArrived();
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	vi.useFakeTimers();
	const pending = client.downloadProject("alpha");
	await arrived;
	await vi.advanceTimersByTimeAsync(6000);
	vi.useRealTimers();
	expect(await (await pending).text()).toBe("zip");
}, 20_000);

test("duplicate gets the long budget, not the ordinary five seconds", async () => {
	const budgets = recordBudgets();
	let requestArrived: () => void = () => undefined;
	const arrived = new Promise<void>((resolve) => {
		requestArrived = resolve;
	});
	const port = await startUpstream((_request, response) => {
		// Longer than AGENT_TIMEOUT_MS, shorter than the clone-sized budget.
		setTimeout(() => {
			response.writeHead(204);
			response.end();
		}, 6000);
		requestArrived();
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	vi.useFakeTimers();
	const pending = client.duplicateProject("alpha", "beta");
	// Wait for the upstream handler to register its delay, then move it past
	// the ordinary budget instead of waiting six real seconds for it.
	await arrived;
	await vi.advanceTimersByTimeAsync(6000);
	vi.useRealTimers();
	await expect(pending).resolves.toBeUndefined();
	// It only survives a six-second reply because it asked for the
	// clone-sized budget rather than the ordinary five seconds.
	expect(budgets).toEqual([5 * 60 * 1000]);
}, 20_000);

test("an ordinary call still gives up after five seconds", async () => {
	const budgets = recordBudgets();
	const port = await startUpstream(() => {
		// Never answer.
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	// Left on real time: this budget is a native AbortSignal.timeout that fake
	// timers cannot move, and the five seconds are the point of the test.
	const error = await client.renameProject("alpha", "beta").catch((caught) => caught);
	expect(error).toBeInstanceOf(AgentCallError);
	expect((error as AgentCallError).code).toBe("AGENT_UNAVAILABLE");
	expect(budgets).toEqual([AGENT_TIMEOUT_MS]);
}, 20_000);

test("a protocol probe that takes two and a half seconds still answers", async () => {
	// The agent's own probe may use 3 s (2 s plain HTTP, then 1 s TLS), so the
	// API's wait must outlast a plain-HTTP server's slow first compile
	// (SPEC.md section 14).
	const port = await startUpstream((_request, response) => {
		setTimeout(() => {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					service: {
						port: 5173,
						protocol: "tcp",
						addresses: ["127.0.0.1"],
						protocolHint: "http",
						protocolKnown: true,
						previewReachability: "reachable",
						system: false,
						observedAt: new Date().toISOString(),
					},
				}),
			);
		}, 2500);
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	const service = await client.probeProtocol(5173);
	expect(service.protocolKnown).toBe(true);
}, 20_000);

test("a protocol probe gives up after three and a half seconds, not five", async () => {
	const budgets = recordBudgets();
	const port = await startUpstream(() => {
		// Never answer.
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	const started = Date.now();
	const error = await client.probeProtocol(5173).catch((caught) => caught);
	expect(error).toBeInstanceOf(AgentCallError);
	expect(Date.now() - started).toBeLessThan(AGENT_TIMEOUT_MS);
	expect(budgets).toEqual([AGENT_PROBE_TIMEOUT_MS]);
	expect(AGENT_PROBE_TIMEOUT_MS).toBe(3500);
}, 20_000);

test("an agent error answer carries its HTTP status", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(404, { "content-type": "application/json" });
		response.end(JSON.stringify({ message: "Route not found", statusCode: 404 }));
	});
	const client = new AgentClient("127.0.0.1", port, "token");
	const error = await client.probeProtocol(5173).catch((caught) => caught);
	expect((error as AgentCallError).status).toBe(404);
});

test("a download that streams slowly after its headers is not cut off", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(200, { "content-type": "application/zip" });
		response.write("first");
		setTimeout(() => response.end("second"), 6000);
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	vi.useFakeTimers();
	const upstream = await client.downloadProject("alpha");
	// Far past the header budget: once bytes are flowing there is no cap.
	await vi.advanceTimersByTimeAsync(60_000);
	vi.useRealTimers();
	expect(await upstream.text()).toBe("firstsecond");
}, 20_000);

test("a caller cannot override the bearer token on fetchRaw", async () => {
	let seen: string | undefined;
	const port = await startUpstream((request, response) => {
		seen = request.headers.authorization;
		response.writeHead(204);
		response.end();
	});
	const client = new AgentClient("127.0.0.1", port, "real-token");

	await client.fetchRaw("GET", "/projects/lab/tree", {
		headers: { authorization: "Bearer stolen" },
	});
	expect(seen).toBe("Bearer real-token");
});

test("an agent that answers with a redirect is treated as unavailable", async () => {
	let followed = false;
	const port = await startUpstream((request, response) => {
		if (request.url === "/elsewhere") followed = true;
		response.writeHead(307, { location: "/elsewhere" });
		response.end();
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	// Each call starts only when awaited, so no rejection is left unhandled while an earlier one runs.
	for (const attempt of [
		() => client.listProjects(),
		() => client.fetchRaw("GET", "/projects/p/files"),
		() => client.downloadProject("p"),
	]) {
		const error = await attempt().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AgentCallError);
		expect((error as AgentCallError).code).toBe("AGENT_UNAVAILABLE");
	}
	expect(followed).toBe(false);
});

const UUID = "550e8400-e29b-41d4-a716-446655440000";

/** A body that sends some bytes and then fails mid-stream, as a dropped connection does. */
function brokenBody(): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"partial":'));
			controller.error(new Error("connection reset"));
		},
	});
}

test("in the API a body that breaks mid-stream reads as no payload", async () => {
	await expect(readJson(new Response(brokenBody()))).resolves.toBeUndefined();
});

test("an empty body reads as no payload", async () => {
	await expect(readJson(new Response(""))).resolves.toBeUndefined();
	await expect(readJson(new Response(null))).resolves.toBeUndefined();
});

test("a body that is not JSON reads as no payload", async () => {
	await expect(readJson(new Response("not json"))).resolves.toBeUndefined();
});

test("an empty success answer resolves the call", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(204);
		response.end();
	});
	const client = new AgentClient("127.0.0.1", port, "token");
	await expect(client.setLogLevel("debug")).resolves.toBeUndefined();
});

test("a language server is reached on its own socket path, with the slug encoded", () => {
	const client = new AgentClient("10.0.0.5", 7000, "secret");
	expect(client.languageServerUrl("my app", "typescript")).toBe(
		"ws://10.0.0.5:7000/projects/my%20app/language-servers/typescript",
	);
});

test("an answered terminal question posts the body behind the token and reads 204 as taken", async () => {
	let seen: { method?: string; url?: string; auth?: string; body: string } = {
		body: "",
	};
	const port = await startUpstream((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			seen = {
				method: request.method,
				url: request.url,
				auth: request.headers.authorization,
				body: Buffer.concat(chunks).toString(),
			};
			response.writeHead(204);
			response.end();
		});
	});
	const client = new AgentClient("127.0.0.1", port, "real-token");

	const answer = { id: "toolu_1", inTerminal: true as const };
	await expect(client.answerTerminalQuestion("term-1", answer)).resolves.toBe(true);
	expect(seen).toEqual({
		method: "POST",
		url: "/terminals/term-1/question",
		auth: "Bearer real-token",
		body: JSON.stringify(answer),
	});
});

test("a terminal question the agent no longer holds reads as gone, not as an error", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(409, { "content-type": "application/json" });
		response.end("{}");
	});
	const client = new AgentClient("127.0.0.1", port, "t");

	await expect(
		client.answerTerminalQuestion("term-1", { id: "toolu_1", answers: {} }),
	).resolves.toBe(false);
});

test("any other agent failure on a terminal question is raised", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(404, { "content-type": "application/json" });
		response.end(
			JSON.stringify({ error: { code: "TERMINAL_NOT_FOUND", message: "no" } }),
		);
	});
	const client = new AgentClient("127.0.0.1", port, "t");

	await expect(
		client.answerTerminalQuestion("term-1", { id: "toolu_1", inTerminal: true }),
	).rejects.toMatchObject({ code: "TERMINAL_NOT_FOUND" });
});

test("an agent error answer on the download path and the raw reader carries its status", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(409, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { code: "BUSY", message: "busy" } }));
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	const download = await client.downloadProject("alpha").catch((caught) => caught);
	expect(download).toBeInstanceOf(AgentCallError);
	expect([download.code, download.status]).toEqual(["BUSY", 409]);

	const raw = await readAgentError(await client.fetchRaw("GET", "/projects/alpha/x"));
	expect([raw.code, raw.message, raw.status]).toEqual(["BUSY", "busy", 409]);
});

test("every method checks a reply against its schema and fails as an unavailable agent", async () => {
	const port = await startUpstream((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(JSON.stringify({ unexpected: true }));
	});
	const client = new AgentClient("127.0.0.1", port, "token");

	// Each call starts only when the one before has settled, so no rejection is left unhandled.
	const attempts = [
		() => client.listProjects(),
		() => client.createProject({ slug: "alpha", source: "new", gitInit: false }),
		() => client.terminalsExit(),
		() => client.openForward(3000),
		() => client.createRecoveryPoint("alpha", { projectId: UUID, pointId: UUID }),
		() => client.probeProtocol(5173),
		() => client.stopProcess(10, { startTicks: 1, force: false }),
		() => client.listRecoveryAsides(),
	];
	for (const attempt of attempts) {
		const error = await attempt().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AgentCallError);
		expect((error as AgentCallError).code).toBe("AGENT_UNAVAILABLE");
	}
});

test("a project slug is encoded in every agent URL", async () => {
	const seen: string[] = [];
	const port = await startUpstream((request, response) => {
		seen.push(`${request.method} ${request.url}`);
		response.writeHead(204);
		response.end();
	});
	const client = new AgentClient("127.0.0.1", port, "token");
	const slug = "a/b c";

	await client.renameProject(slug, "x");
	await client.duplicateProject(slug, "x");
	await client.deleteProject(slug);
	await client.gitInit(slug);
	await client.downloadProject(slug);
	await client.restoreRecoveryPoint(slug, "p/q", {
		projectId: UUID,
		sha256: "a".repeat(64),
	});

	expect(seen).toEqual([
		"POST /projects/a%2Fb%20c/rename",
		"POST /projects/a%2Fb%20c/duplicate",
		"DELETE /projects/a%2Fb%20c",
		"POST /projects/a%2Fb%20c/git-init",
		"GET /projects/a%2Fb%20c/archive",
		"POST /projects/a%2Fb%20c/recovery-points/p%2Fq/restore",
	]);
	expect(client.projectEventsUrl(slug)).toContain("/projects/a%2Fb%20c/events");
	expect(client.checkOutputUrl(slug, "t")).toContain("/projects/a%2Fb%20c/checks/");
});

/** A body that sends `first` and then never another byte. */
function stalledBody(first = "{"): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(first));
		},
	});
}

test("a bounded read gives the whole body back under its cap", async () => {
	const body = await readBounded(new Response("hello"), 5, 1000);
	expect(body?.toString("utf8")).toBe("hello");
	await expect(readBounded(new Response(null), 5, 1000)).resolves.toEqual(
		Buffer.alloc(0),
	);
});

test("a bounded read stops at its cap and cancels the rest", async () => {
	let cancelled = false;
	const endless = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array(1024));
		},
		cancel() {
			cancelled = true;
		},
	});
	await expect(readBounded(new Response(endless), 4096, 1000)).resolves.toBeNull();
	expect(cancelled).toBe(true);
});

test("a bounded read that stalls gives up when its budget runs out", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array(1));
		},
		cancel() {
			cancelled = true;
		},
	});
	const reading = readBounded(new Response(body), 1024, 30_000).catch(
		(caught: unknown) => caught,
	);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(await reading).toBeInstanceOf(AgentStreamError);
	expect(cancelled).toBe(true);
});

// SPEC.md §24.2: an error body is small, so it is read under 16 KiB and 10 s.
test("an error body is read under its own small cap", async () => {
	const big = JSON.stringify({
		error: { code: "PATH_INVALID", message: "x".repeat(AGENT_ERROR_BODY_LIMIT_BYTES) },
	});
	const error = await readAgentError(new Response(big, { status: 400 }));
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.message).toBe("agent response too large");
	expect(error.status).toBe(400);
});

test("an error body that stalls reads as a failed agent after ten seconds", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const reading = readAgentError(new Response(stalledBody(), { status: 404 }));
	await vi.advanceTimersByTimeAsync(AGENT_ERROR_BODY_TIMEOUT_MS);
	const error = await reading;
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.status).toBe(404);
});

test("a bounded JSON read is undefined for anything it cannot use", async () => {
	await expect(readBoundedJson(new Response('{"a":1}'), 64, 1000)).resolves.toEqual({
		a: 1,
	});
	await expect(readBoundedJson(new Response("x".repeat(65)), 64, 1000)).resolves.toBe(
		undefined,
	);
	await expect(readBoundedJson(new Response("not json"), 64, 1000)).resolves.toBe(
		undefined,
	);
	await expect(readBoundedJson(new Response(brokenBody()), 64, 1000)).resolves.toBe(
		undefined,
	);
});

/** A JSON string literal of exactly `bytes` bytes. */
function jsonOfBytes(bytes: number): string {
	return `"${"x".repeat(bytes - 2)}"`;
}

test("the API readJson keeps the cap: at it reads, one over is too large", async () => {
	await expect(readJson(new Response(jsonOfBytes(64)), 64)).resolves.toHaveLength(62);
	const error = await readJson(new Response(jsonOfBytes(65)), 64).catch(
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(AgentCallError);
	expect(error).not.toBeInstanceOf(AgentStreamError);
	expect((error as AgentCallError).code).toBe("AGENT_UNAVAILABLE");
	expect((error as AgentCallError).message).toBe("agent response too large");
});

test("the API readJson defaults to the agent JSON limit", async () => {
	await expect(
		readJson(new Response(jsonOfBytes(AGENT_JSON_LIMIT_BYTES))),
	).resolves.toHaveLength(AGENT_JSON_LIMIT_BYTES - 2);
	await expect(
		readJson(new Response(jsonOfBytes(AGENT_JSON_LIMIT_BYTES + 1))),
	).rejects.toThrow("agent response too large");
});

test("the API readJson takes the larger diff cap a diff route passes", async () => {
	await expect(
		readJson(new Response(jsonOfBytes(MAX_DIFF_REPLY_BYTES)), MAX_DIFF_REPLY_BYTES),
	).resolves.toHaveLength(MAX_DIFF_REPLY_BYTES - 2);
	await expect(
		readJson(new Response(jsonOfBytes(MAX_DIFF_REPLY_BYTES + 1)), MAX_DIFF_REPLY_BYTES),
	).rejects.toThrow("agent response too large");
});

test("a bounded read keeps a body at its cap and refuses one byte more", async () => {
	expect((await readBounded(new Response("abcd"), 4, 1000))?.toString()).toBe("abcd");
	await expect(readBounded(new Response("abcde"), 4, 1000)).resolves.toBeNull();
	await expect(
		readBounded(new Response(brokenBody()), 64, 1000),
	).rejects.toBeInstanceOf(AgentStreamError);
});

test("a bounded JSON read parses at its cap and is undefined one over or empty", async () => {
	await expect(
		readBoundedJson(new Response(jsonOfBytes(64)), 64, 1000),
	).resolves.toHaveLength(62);
	await expect(
		readBoundedJson(new Response(jsonOfBytes(65)), 64, 1000),
	).resolves.toBeUndefined();
	await expect(readBoundedJson(new Response(""), 64, 1000)).resolves.toBeUndefined();
	await expect(readBoundedJson(new Response(null), 64, 1000)).resolves.toBeUndefined();
});

test("a bounded JSON read that stalls is undefined when its budget runs out", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const reading = readBoundedJson(new Response(stalledBody()), 64, 5000);
	await vi.advanceTimersByTimeAsync(5000);
	await expect(reading).resolves.toBeUndefined();
});

test("an error body keeps the agent's code, message and status", async () => {
	const body = JSON.stringify({ error: { code: "PATH_INVALID", message: "bad path" } });
	const error = await readAgentError(new Response(body, { status: 400 }));
	expect(error.code).toBe("PATH_INVALID");
	expect(error.message).toBe("bad path");
	expect(error.status).toBe(400);
});

test("an empty, missing, non-JSON or broken error body is a failed agent with the status", async () => {
	for (const body of ["", null, "not json", brokenBody()]) {
		const error = await readAgentError(new Response(body, { status: 502 }));
		expect(error).toBeInstanceOf(AgentCallError);
		expect(error).not.toBeInstanceOf(AgentStreamError);
		expect(error.code).toBe("AGENT_UNAVAILABLE");
		expect(error.message).toBe("The workspace agent failed");
		expect(error.status).toBe(502);
	}
});

test("an error body exactly at its cap is read; one byte more is too large", async () => {
	const at = JSON.stringify({ error: { code: "PATH_INVALID", message: "" } });
	const padded = at.replace(
		'""',
		`"${"m".repeat(AGENT_ERROR_BODY_LIMIT_BYTES - at.length)}"`,
	);
	expect(Buffer.byteLength(padded)).toBe(AGENT_ERROR_BODY_LIMIT_BYTES);
	// The message passes the error schema's length cap, so the code falls back; the read itself succeeded.
	const read = await readAgentError(new Response(padded, { status: 400 }));
	expect(read.message).not.toBe("agent response too large");
	const over = await readAgentError(new Response(`${padded} `, { status: 400 }));
	expect(over.message).toBe("agent response too large");
	expect(over.status).toBe(400);
});
