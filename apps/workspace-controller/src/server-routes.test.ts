// What every per-instance route shares: the name is checked before the body,
// and a finished operation logs its line with how long it took.
import { collectingLogger } from "@portikus/observability/testing";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeWorkspaceProvider } from "./fake-provider.js";
import { buildServer } from "./server.js";

const TOKEN = "test-token-value";
const WS = "ws-abc";
const headers = { authorization: `Bearer ${TOKEN}` };

let provider: FakeWorkspaceProvider;
let app: FastifyInstance;
let lines: Record<string, unknown>[];

beforeEach(() => {
	provider = new FakeWorkspaceProvider();
	const collected = collectingLogger();
	lines = collected.lines;
	app = buildServer({
		provider,
		seedHost: provider,
		token: TOKEN,
		logger: collected.logger,
	});
});

afterEach(async () => {
	await app.close();
});

const NAMED_ROUTES = [
	["POST", "start"],
	["POST", "stop"],
	["POST", "reset-docker"],
	["POST", "rebuild"],
	["GET", "processes"],
	["POST", "processes/7/signal"],
	["PUT", "cpu-allowance"],
	["PUT", "limits"],
	["GET", "added-packages"],
	["POST", "replace-home"],
	["POST", "volumes"],
] as const;

test.each(NAMED_ROUTES)(
	"%s /instances/:name/%s checks the name before the body",
	async (method, route) => {
		const res = await app.inject({
			method,
			url: `/instances/BAD!/${route}`,
			headers,
			...(method === "GET" ? {} : { payload: { nonsense: -1 } }),
		});
		expect(res.statusCode).toBe(400);
		expect(res.json().code).toBe("INVALID_NAME");
	},
);

function logged(msg: string): Record<string, unknown> {
	const line = lines.find((l) => l.msg === msg);
	if (!line) throw new Error(`no "${msg}" line`);
	return line;
}

test("each finished instance operation logs its line, with its duration", async () => {
	const inject = (url: string, payload: object) =>
		app.inject({ method: "POST", url, headers, payload });

	expect(
		(
			await inject("/instances", {
				name: WS,
				homeGiB: 25,
				dockerGiB: 20,
				recoveryGiB: 3,
			})
		).statusCode,
	).toBe(201);
	expect(logged("instance created")).toMatchObject({
		instance: WS,
		created: true,
		durationMs: expect.any(Number),
	});

	const start = await inject(`/instances/${WS}/start`, {
		timeoutSeconds: 10,
		agentToken: "a".repeat(64),
		hostname: "tw7",
		previewHostSuffix: "preview.example.edu",
		timezone: "America/New_York",
	});
	expect(start.statusCode).toBe(200);
	expect(logged("instance started")).toMatchObject({
		instance: WS,
		durationMs: expect.any(Number),
	});

	expect(
		(await inject(`/instances/${WS}/stop`, { timeoutSeconds: 5 })).statusCode,
	).toBe(200);
	expect(logged("instance stopped")).toMatchObject({
		instance: WS,
		forced: false,
		durationMs: expect.any(Number),
	});

	expect(
		(await inject(`/instances/${WS}/reset-docker`, { dockerGiB: 20 })).statusCode,
	).toBe(204);
	expect(logged("docker reset")).toMatchObject({
		instance: WS,
		durationMs: expect.any(Number),
	});

	expect(
		(await inject(`/instances/${WS}/rebuild`, { resetDocker: true, dockerGiB: 20 }))
			.statusCode,
	).toBe(200);
	expect(logged("instance rebuilt")).toMatchObject({
		instance: WS,
		resetDocker: true,
		durationMs: expect.any(Number),
	});

	provider.addVolume(`${WS}-home-import`);
	const replaced = await inject(`/instances/${WS}/replace-home`, {});
	expect(replaced.statusCode).toBe(200);
	expect(logged("home replaced")).toMatchObject({
		instance: WS,
		kept: replaced.json().kept,
		durationMs: expect.any(Number),
	});

	expect(
		(await inject(`/instances/${WS}/volumes`, { homeGiB: 30, dockerGiB: 25 }))
			.statusCode,
	).toBe(200);
	const grown = logged("volumes grown");
	expect(grown).toMatchObject({ instance: WS, homeGiB: 30, dockerGiB: 25 });
	expect(grown).not.toHaveProperty("durationMs");
});
