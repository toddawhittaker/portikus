import Fastify from "fastify";
import { expect, test } from "vitest";
import { quietLogController, registerRequestLogging } from "./fastify.js";
import type { LogLevel } from "./logger.js";
import { collectingLogger, lineAt } from "./testing.js";

function buildApp(level: LogLevel = "info") {
	const { logger, lines } = collectingLogger(level);
	const app = Fastify({ loggerInstance: logger, logController: quietLogController() });
	registerRequestLogging(app, { debugPaths: ["/health"] });

	app.get("/health", async () => ({ status: "ok" }));
	app.get("/ok", async () => ({ ok: true }));
	app.get("/x", async () => ({ ok: true }));
	app.get("/forbidden", async (_request, reply) =>
		reply.code(403).send({ code: "FORBIDDEN", message: "no" }),
	);
	app.get("/agent-shaped", async (_request, reply) =>
		reply.code(409).send({ error: { code: "CONFLICT", message: "already running" } }),
	);
	app.get("/boom", async () => {
		throw new Error("kaboom");
	});
	app.get("/workspaces/:id", async () => ({ ok: true }));
	app.get("/admin/users/:id/settings", async () => ({ ok: true }));
	app.get("/long", async (_request, reply) =>
		reply.code(400).send({ code: "BAD_REQUEST", message: "x".repeat(500) }),
	);
	app.get("/me", async (_request, reply) =>
		reply.code(401).send({ code: "UNAUTHENTICATED", message: "sign in" }),
	);
	app.get("/stale", async (request, reply) => {
		(request as { user?: { id: string } }).user = { id: "user-1" };
		return reply.code(401).send({ code: "UNAUTHENTICATED", message: "sign in" });
	});
	app.get("/limited", async (_request, reply) =>
		reply.code(429).send({ code: "RATE_LIMITED", message: "slow down" }),
	);
	app.get("/missing", async (_request, reply) =>
		reply.code(404).send({ code: "NOT_FOUND", message: "no such thing" }),
	);
	app.get("/whoami", async (request) => {
		(request as { user?: { id: string } }).user = { id: "user-1" };
		return { ok: true };
	});

	const requests = () => lines.filter((line) => line.msg === "request");
	return { app, lines, requests };
}

test("a successful request logs one info line with the request id", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/ok" });
	expect(requests()).toHaveLength(1);
	const line = lineAt(requests(), 0);
	expect(line.level).toBe("info");
	expect(line.method).toBe("GET");
	expect(line.route).toBe("/ok");
	expect(line.path).toBe("/ok");
	expect(line.status).toBe(200);
	expect(typeof line.durationMs).toBe("number");
	expect(typeof line.reqId).toBe("string");
});

test("a debug path is silent at info and logged at debug", async () => {
	const quiet = buildApp("info");
	await quiet.app.inject({ method: "GET", url: "/health" });
	expect(quiet.requests()).toHaveLength(0);

	const loud = buildApp("debug");
	await loud.app.inject({ method: "GET", url: "/health" });
	expect(lineAt(loud.requests(), 0).level).toBe("debug");
});

test("an unmatched route logs only at debug, without Fastify's message", async () => {
	const quiet = buildApp("info");
	await quiet.app.inject({ method: "GET", url: "/nope" });
	expect(quiet.requests()).toHaveLength(0);
	const { app, requests } = buildApp("debug");
	await app.inject({ method: "GET", url: "/nope" });
	const line = lineAt(requests(), 0);
	expect(line.level).toBe("debug");
	expect(line.status).toBe(404);
	expect(line.route).toBeNull();
	expect(JSON.stringify(line)).not.toContain("Route GET:/nope not found");
});

test("a long path is cut to 200 characters", async () => {
	const { app, requests } = buildApp("debug");
	await app.inject({ method: "GET", url: `/${"a".repeat(5000)}` });
	expect(String(lineAt(requests(), 0).path).length).toBe(201);
});

test("an error body's code reaches the line and its message does not", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/forbidden" });
	const line = lineAt(requests(), 0);
	expect(line.level).toBe("info");
	expect(line.status).toBe(403);
	expect(line.code).toBe("FORBIDDEN");
	expect(line.error).toBeUndefined();
});

test("a 4xx refusal logs at info; only a 429 is a warning", async () => {
	const { app, requests } = buildApp();
	for (const url of [
		"/me",
		"/stale",
		"/forbidden",
		"/agent-shaped",
		"/long",
		"/limited",
	]) {
		await app.inject({ method: "GET", url });
	}
	expect(requests().map((line) => [line.status, line.level])).toEqual([
		[401, "info"],
		[401, "info"],
		[403, "info"],
		[409, "info"],
		[400, "info"],
		[429, "warn"],
	]);
});

test("a matched route's 404 logs at info", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/missing" });
	expect(lineAt(requests(), 0)).toMatchObject({
		status: 404,
		level: "info",
		route: "/missing",
	});
});

test("the agent's nested error shape is extracted too", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/agent-shaped" });
	const line = lineAt(requests(), 0);
	expect(line.code).toBe("CONFLICT");
	expect(JSON.stringify(line)).not.toContain("already running");
});

test("a thrown error logs at error level with status 500", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/boom" });
	const line = lineAt(requests(), 0);
	expect(line.level).toBe("error");
	expect(line.status).toBe(500);
});

test("a query string never reaches the line", async () => {
	const { app, lines, requests } = buildApp();
	await app.inject({ method: "GET", url: "/x?token=abc" });
	expect(lineAt(requests(), 0).path).toBe("/x");
	expect(JSON.stringify(lines)).not.toContain("abc");
});

test("an id outside a workspace route is not labelled as a workspace", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/admin/users/u-1/settings" });
	expect(lineAt(requests(), 0).workspaceId).toBeUndefined();
});

test("agent response text stays out of the request line", async () => {
	// Built at run time: the marker stands for text a workspace wrote.
	const marker = `marker-${Math.random().toString(36).slice(2)}`;
	const { app, lines } = buildApp("debug");
	app.get("/relayed", async (_request, reply) =>
		reply
			.code(400)
			.send({ error: { code: "GIT_FAILED", message: `fatal: ${marker}` } }),
	);
	app.get("/odd-code", async (_request, reply) =>
		reply.code(400).send({ code: `not a code ${marker}`, message: marker }),
	);
	await app.inject({ method: "GET", url: "/relayed" });
	await app.inject({ method: "GET", url: "/odd-code" });
	expect(JSON.stringify(lines)).not.toContain(marker);
});

test("the workspace id and the signed-in user are named when known", async () => {
	const { app, requests } = buildApp();
	await app.inject({ method: "GET", url: "/workspaces/w-1" });
	expect(lineAt(requests(), 0).workspaceId).toBe("w-1");

	await app.inject({ method: "GET", url: "/whoami" });
	expect(lineAt(requests(), 1).userId).toBe("user-1");
});
