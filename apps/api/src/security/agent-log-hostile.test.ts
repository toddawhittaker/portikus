import { CookieJar, csrfHeaders, loginAs } from "@portikus/auth/testing";
import { AGENT_LOG_MAX_REPLY_BYTES } from "@portikus/contracts";
import { dbTest } from "@portikus/db/testing";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { PUBLIC_URL, useApiWorld } from "../testing/test-support.js";

/**
 * The admin agent-log route against a hostile workspace agent. The agent runs
 * as the student, so its log reply is untrusted (SPEC.md 24.1, ADR 0060): the
 * API must refuse an oversize or off-schema reply with a clear error, strip
 * control characters, and never crash.
 */

const TOKEN = "hostile-log-token";

let hostile: FastifyInstance;
let hostilePort: number;
/** The raw body the hostile agent answers `GET /log` with, and its status. */
let reply: string;
let status = 200;
let carol: CookieJar;
let workspaceId: string;

const world = useApiWorld({ config: () => ({ AGENT_PORT: hostilePort }) });

beforeAll(async () => {
	hostile = Fastify();
	hostile.get("/log", async (_request, response) =>
		response.status(status).header("content-type", "application/json").send(reply),
	);
	await hostile.listen({ port: 0, host: "127.0.0.1" });
	const address = hostile.server.address();
	hostilePort = typeof address === "object" && address ? address.port : 0;
});

afterAll(async () => {
	await hostile.close();
});

beforeEach(async () => {
	status = 200;
	const alice = new CookieJar();
	await loginAs(world.app, "alice", alice);
	carol = new CookieJar();
	await loginAs(world.app, "carol", carol);
	workspaceId = (
		await world.app.inject({
			method: "POST",
			url: "/workspaces",
			headers: csrfHeaders(alice, PUBLIC_URL),
		})
	).json().id;
	await world.db
		.updateTable("workspaces")
		.set({ state: "running", agent_address: "127.0.0.1", agent_token: TOKEN })
		.where("id", "=", workspaceId)
		.execute();
});

function readLog() {
	return world.app.inject({
		method: "GET",
		url: `/admin/workspaces/${workspaceId}/agent-log`,
		headers: { cookie: carol.cookieHeader() },
	});
}

const line = (msg: string) => ({
	time: "2026-10-10T00:00:00.000Z",
	level: "warn",
	msg,
});

dbTest("an oversize reply is refused, not buffered", async () => {
	reply = JSON.stringify({
		lines: [line("x".repeat(AGENT_LOG_MAX_REPLY_BYTES + 10))],
	});
	const res = await readLog();
	expect(res.statusCode).toBe(503);
	expect(res.json().code).toBe("AGENT_UNAVAILABLE");
	expect(res.json().message).toMatch(/too large/);
});

dbTest("a reply off the schema is refused with a clear error", async () => {
	for (const body of [
		"not json",
		"[]",
		JSON.stringify({ lines: [{ ...line("m"), path: "/home/student/secret" }] }),
		JSON.stringify({ lines: [{ ...line("m"), level: "info" }] }),
		JSON.stringify({ lines: Array.from({ length: 201 }, () => line("m")) }),
	]) {
		reply = body;
		const res = await readLog();
		expect(res.statusCode).toBe(503);
		expect(res.json()).toEqual({
			code: "AGENT_UNAVAILABLE",
			message: "The workspace agent sent a log we could not read.",
		});
	}
});

dbTest("an agent's own error text never reaches the administrator", async () => {
	status = 500;
	reply = JSON.stringify({ error: { code: "INTERNAL", message: "zzsecret" } });
	const res = await readLog();
	expect(res.statusCode).toBe(503);
	expect(res.json()).toEqual({
		code: "AGENT_UNAVAILABLE",
		message: "The workspace agent did not send its log.",
	});
});

dbTest("control characters are stripped from every string", async () => {
	reply = JSON.stringify({
		lines: [
			{
				...line("first\nforged line\u001b[31m red\u0007\u009b"),
				code: "E\r\nX",
			},
		],
	});
	const res = await readLog();
	expect(res.statusCode).toBe(200);
	expect(res.json()).toEqual({
		lines: [
			{
				time: "2026-10-10T00:00:00.000Z",
				level: "warn",
				msg: "firstforged line[31m red",
				code: "EX",
			},
		],
	});
});

dbTest("the API still answers after a hostile reply", async () => {
	reply = "{".repeat(1000);
	expect((await readLog()).statusCode).toBe(503);
	reply = JSON.stringify({ lines: [line("ok")] });
	const res = await readLog();
	expect(res.statusCode).toBe(200);
	expect(res.json().lines).toHaveLength(1);
});
