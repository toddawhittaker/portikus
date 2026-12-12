import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	AGENT_JSON_LIMIT_BYTES,
	AgentCallError,
	AgentStreamError,
	agentErrorFrom,
	callAgent,
	readCapped,
	readJson,
	throwOnRedirect,
	unreachable,
} from "./index.js";

/**
 * The agent runs in the student's container, so its replies are untrusted:
 * capped bodies, no redirects, and a broken body is a failed agent
 * (SPEC.md §24.6).
 */

let handler: http.RequestListener = () => {};
let server: http.Server;
let port: number;

beforeEach(async () => {
	server = http.createServer((req, res) => handler(req, res));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

function call(method = "GET", body?: unknown, timeoutMs = 5000): Promise<unknown> {
	return callAgent(
		{ address: "127.0.0.1", port, token: "secret" },
		method,
		"/x",
		body,
		timeoutMs,
	);
}

function failure(promise: Promise<unknown>): Promise<AgentCallError> {
	return promise.then(
		() => {
			throw new Error("expected a failure");
		},
		(error: unknown) => {
			expect(error).toBeInstanceOf(AgentCallError);
			return error as AgentCallError;
		},
	);
}

test("a call sends the bearer token and JSON body and returns the parsed reply", async () => {
	let seen: { auth?: string; type?: string; body: string; method?: string } = {
		body: "",
	};
	handler = (req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			seen = {
				auth: req.headers.authorization,
				type: req.headers["content-type"],
				body,
				method: req.method,
			};
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
	};
	await expect(call("POST", { a: 1 })).resolves.toEqual({ ok: true });
	expect(seen).toEqual({
		auth: "Bearer secret",
		type: "application/json",
		body: '{"a":1}',
		method: "POST",
	});
});

test("a call without a body sends no content type", async () => {
	let type: string | undefined = "unset";
	handler = (req, res) => {
		type = req.headers["content-type"];
		res.writeHead(204);
		res.end();
	};
	await expect(call("DELETE")).resolves.toBeUndefined();
	expect(type).toBeUndefined();
});

test("a redirect is refused and never followed", async () => {
	let followed = false;
	handler = (req, res) => {
		if (req.url === "/elsewhere") followed = true;
		res.writeHead(307, { location: "/elsewhere" });
		res.end();
	};
	const error = await failure(call());
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.message).toBe("The workspace agent redirected");
	expect(followed).toBe(false);
});

test("throwOnRedirect passes any non-3xx answer", () => {
	expect(() => throwOnRedirect(new Response(null, { status: 200 }))).not.toThrow();
	expect(() => throwOnRedirect(new Response(null, { status: 404 }))).not.toThrow();
	expect(() => throwOnRedirect(new Response(null, { status: 302 }))).toThrow(
		AgentCallError,
	);
});

test("a reply past the cap is refused, not buffered", async () => {
	handler = (_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(`"${"x".repeat(AGENT_JSON_LIMIT_BYTES + 10)}"`);
	};
	const error = await failure(call());
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.message).toBe("agent response too large");
});

test("readJson honours a caller's larger cap", async () => {
	const big = `"${"x".repeat(AGENT_JSON_LIMIT_BYTES + 10)}"`;
	await expect(
		readJson(new Response(big), 2 * AGENT_JSON_LIMIT_BYTES),
	).resolves.toHaveLength(AGENT_JSON_LIMIT_BYTES + 10);
});

test("a body that breaks mid-stream throws", async () => {
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"a":'));
			controller.error(new Error("reset"));
		},
	});
	const error = await failure(readJson(new Response(broken)));
	expect(error).toBeInstanceOf(AgentStreamError);
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.message).toBe("The workspace agent could not be reached");
});

test("a connection dropped mid-body throws", async () => {
	handler = (_req, res) => {
		res.writeHead(200, {
			"content-type": "application/json",
			"content-length": "1000",
		});
		res.write('{"a":');
		setTimeout(() => res.destroy(), 20);
	};
	expect((await failure(call())).code).toBe("AGENT_UNAVAILABLE");
});

test("an empty body, no body, or a non-JSON body reads as undefined", async () => {
	await expect(readJson(new Response(""))).resolves.toBeUndefined();
	await expect(readJson(new Response(null))).resolves.toBeUndefined();
	await expect(readJson(new Response("not json"))).resolves.toBeUndefined();
});

test("an error reply keeps the agent's code and the HTTP status", async () => {
	handler = (_req, res) => {
		res.writeHead(404, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: { code: "PROJECT_NOT_FOUND", message: "gone" } }));
	};
	const error = await failure(call());
	expect(error.code).toBe("PROJECT_NOT_FOUND");
	expect(error.message).toBe("gone");
	expect(error.status).toBe(404);
});

test("an error reply without an agent error body is unavailable", async () => {
	handler = (_req, res) => {
		res.writeHead(500);
		res.end("oops");
	};
	const error = await failure(call());
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.message).toBe("The workspace agent failed");
	expect(error.status).toBe(500);
});

test("an unreachable or hanging agent is unavailable", async () => {
	handler = () => {};
	const hung = await failure(call("GET", undefined, 100));
	expect(hung.code).toBe("AGENT_UNAVAILABLE");

	const closed = port;
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
	const down = await failure(
		callAgent(
			{ address: "127.0.0.1", port: closed, token: "t" },
			"GET",
			"/x",
			undefined,
			1000,
		),
	);
	expect(down.message).toBe("The workspace agent could not be reached");
	server = http.createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

test("readCapped stops at the cap and cancels the rest unread", async () => {
	let pulls = 0;
	let cancelled = false;
	const endless = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls += 1;
			controller.enqueue(new Uint8Array(1024));
		},
		cancel() {
			cancelled = true;
		},
	});
	await expect(readCapped(new Response(endless), 4096)).resolves.toBeNull();
	expect(cancelled).toBe(true);
	expect(pulls).toBeLessThan(10);
	const whole = await readCapped(new Response("abc"), 3);
	expect(whole?.toString()).toBe("abc");
	expect((await readCapped(new Response(null), 3))?.length).toBe(0);
});

test("agentErrorFrom reads the agent's code and message and keeps the status", () => {
	const known = agentErrorFrom(
		{ error: { code: "PROJECT_NOT_FOUND", message: "gone" } },
		404,
	);
	expect(known).toBeInstanceOf(AgentCallError);
	expect([known.code, known.message, known.status]).toEqual([
		"PROJECT_NOT_FOUND",
		"gone",
		404,
	]);

	const unknown = agentErrorFrom("oops", 502);
	expect([unknown.code, unknown.message, unknown.status]).toEqual([
		"AGENT_UNAVAILABLE",
		"The workspace agent failed",
		502,
	]);
	expect(agentErrorFrom(undefined).status).toBeUndefined();
});

test("an agent error with an over-long message is an unavailable agent", () => {
	const long = agentErrorFrom(
		{ error: { code: "PROCESS_PROTECTED", message: "zzsecret".repeat(100) } },
		403,
	);
	expect([long.code, long.message]).toEqual([
		"AGENT_UNAVAILABLE",
		"The workspace agent failed",
	]);
});

test("unreachable is an unavailable agent with no status", () => {
	const error = unreachable();
	expect(error).toBeInstanceOf(AgentCallError);
	expect([error.code, error.message, error.status]).toEqual([
		"AGENT_UNAVAILABLE",
		"The workspace agent could not be reached",
		undefined,
	]);
});

/** A JSON string literal of exactly `bytes` bytes. */
function jsonOfBytes(bytes: number): string {
	return `"${"x".repeat(bytes - 2)}"`;
}

test("readCapped keeps a body exactly at the cap and refuses one byte more", async () => {
	expect((await readCapped(new Response("abcd"), 4))?.toString()).toBe("abcd");
	await expect(readCapped(new Response("abcde"), 4)).resolves.toBeNull();
});

test("readCapped throws a stream error for a body that breaks mid-stream", async () => {
	const broken = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("{"));
			controller.error(new Error("reset"));
		},
	});
	await expect(readCapped(new Response(broken), 64)).rejects.toBeInstanceOf(
		AgentStreamError,
	);
});

test("readJson reads a body exactly at its cap and refuses one byte more", async () => {
	await expect(readJson(new Response(jsonOfBytes(64)), 64)).resolves.toHaveLength(62);
	const error = await failure(readJson(new Response(jsonOfBytes(65)), 64));
	expect(error).not.toBeInstanceOf(AgentStreamError);
	expect(error.code).toBe("AGENT_UNAVAILABLE");
	expect(error.message).toBe("agent response too large");
	expect(error.status).toBeUndefined();
});

test("readJson's default cap is the agent JSON limit", async () => {
	await expect(
		readJson(new Response(jsonOfBytes(AGENT_JSON_LIMIT_BYTES))),
	).resolves.toHaveLength(AGENT_JSON_LIMIT_BYTES - 2);
	expect(
		(await failure(readJson(new Response(jsonOfBytes(AGENT_JSON_LIMIT_BYTES + 1)))))
			.message,
	).toBe("agent response too large");
});

test("a call whose reply is exactly at the cap succeeds", async () => {
	handler = (_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(jsonOfBytes(AGENT_JSON_LIMIT_BYTES));
	};
	await expect(call()).resolves.toHaveLength(AGENT_JSON_LIMIT_BYTES - 2);
});

test("a call whose reply is empty or not JSON resolves as undefined", async () => {
	handler = (_req, res) => {
		res.writeHead(200);
		res.end("");
	};
	await expect(call()).resolves.toBeUndefined();
	handler = (_req, res) => {
		res.writeHead(200);
		res.end("not json");
	};
	await expect(call()).resolves.toBeUndefined();
});

test("an error reply past the cap is refused as too large, without the status", async () => {
	handler = (_req, res) => {
		res.writeHead(500, { "content-type": "application/json" });
		res.end(jsonOfBytes(AGENT_JSON_LIMIT_BYTES + 1));
	};
	const error = await failure(call());
	expect(error.message).toBe("agent response too large");
	expect(error.status).toBeUndefined();
});
