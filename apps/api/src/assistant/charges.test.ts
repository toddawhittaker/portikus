/**
 * What an assistant step costs against the cap (SPEC.md section 20.5, "The
 * cap"), end to end through the WebSocket with a scripted fake model: a
 * spent cap makes no model call, and a step stopped by Stop or answered
 * without usage figures is charged its maximum.
 */

import type { AddressInfo } from "node:net";
import {
	CookieJar,
	csrfHeaders,
	loginAs,
	type MockOidcProvider,
	startMockOidcProvider,
} from "@portikus/auth/testing";
import { AI_NOTICE_VERSION, type AssistantServerEvent } from "@portikus/contracts";
import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { createFakeModelClient } from "../ai/fake-model.js";
import { type ModelClient, ModelError, type StepRequest } from "../ai/model.js";
import { sealAiKey } from "../ai/settings.js";
import { recordUsage } from "../ai/usage.js";
import {
	buildTestServer,
	MATRIX_MOCK_USERS,
	PUBLIC_URL,
	testConfig,
} from "../testing/test-support.js";
import { LIMIT_TEXT } from "./budget.js";

const model = vi.hoisted(() => ({ client: null as unknown }));

vi.mock("../ai/model.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../ai/model.js")>()),
	createModelClient: () => model.client,
}));

const CAP = 5_000_000;
let testDb: TestDb;
let mock: MockOidcProvider;
const ORIGIN = new URL(PUBLIC_URL).origin;

beforeAll(async () => {
	testDb = await createTestDb();
	mock = await startMockOidcProvider({
		users: MATRIX_MOCK_USERS,
		redirectUris: [`${PUBLIC_URL}/auth/callback`],
	});
});

afterAll(async () => {
	await testDb.close();
	await mock.close();
});

beforeEach(async () => {
	await testDb.truncate();
	await testDb.db
		.updateTable("ai_settings")
		.set({
			enabled: true,
			provider_kind: "openai-compatible",
			base_url: "https://api.openai.com/v1",
			model: "gpt-test",
			key_sealed: sealAiKey(
				testConfig(mock.issuer),
				["sk", "test", "key", "1234"].join("-"),
			),
			key_hint: "1234",
			monthly_token_cap: CAP,
			conversation_token_budget: 200_000,
			notice_version: AI_NOTICE_VERSION,
		})
		.execute();
	model.client = null;
});

async function withApp(run: (app: FastifyInstance) => Promise<void>): Promise<void> {
	const app = buildTestServer(testDb.db, mock.issuer);
	await app.listen({ port: 0, host: "127.0.0.1" });
	try {
		await run(app);
	} finally {
		await app.close();
	}
}

type Client = {
	socket: WebSocket;
	frames: AssistantServerEvent[];
	send: (message: unknown) => void;
	waitFor: (
		match: (frame: AssistantServerEvent) => boolean,
		what: string,
	) => Promise<void>;
};

/** Sign carol in, open a conversation and its socket. */
async function openConversation(
	app: FastifyInstance,
): Promise<Client & { id: string }> {
	const jar = new CookieJar();
	await loginAs(app, "carol", jar);
	const res = await app.inject({
		method: "POST",
		url: "/assistant/conversations",
		headers: csrfHeaders(jar, PUBLIC_URL),
		payload: {},
	});
	expect(res.statusCode, res.body).toBe(201);
	const id = (res.json() as { id: string }).id;
	const { port } = app.server.address() as AddressInfo;
	const socket = new WebSocket(
		`ws://127.0.0.1:${port}/assistant/conversations/${id}/socket`,
		{ headers: { origin: ORIGIN, cookie: jar.cookieHeader() } },
	);
	const frames: AssistantServerEvent[] = [];
	socket.on("message", (data) =>
		frames.push(JSON.parse(data.toString()) as AssistantServerEvent),
	);
	await new Promise<void>((resolve, reject) => {
		socket.once("open", () => resolve());
		socket.once("error", reject);
	});
	const waitFor = (match: (frame: AssistantServerEvent) => boolean, what: string) =>
		new Promise<void>((resolve, reject) => {
			const started = Date.now();
			const check = () => {
				if (frames.some(match)) resolve();
				else if (Date.now() - started > 5000)
					reject(
						new Error(`timed out waiting for ${what}: ${frames.map((f) => f.type)}`),
					);
				else setTimeout(check, 5);
			};
			check();
		});
	await waitFor((f) => f.type === "snapshot", "the snapshot");
	return {
		id,
		socket,
		frames,
		send: (message) => socket.send(JSON.stringify(message)),
		waitFor,
	};
}

/** A call's maximum charge: the request's UTF-8 bytes plus its output limit (SPEC.md 20.5). */
function maximum(request: StepRequest): { input: number; output: number } {
	const { system, messages, tools, maxOutputTokens } = request;
	return {
		input: Buffer.byteLength(
			JSON.stringify({ system, messages, tools, maxOutputTokens }),
			"utf8",
		),
		output: maxOutputTokens,
	};
}

const finished = (f: AssistantServerEvent) => f.type === "turn.finished";

/** This month's usage rows, summed. */
async function usedTokens(): Promise<{ input: number; output: number }> {
	const rows = await testDb.db
		.selectFrom("ai_usage_days")
		.select(["input_tokens", "output_tokens"])
		.execute();
	return rows.reduce(
		(sum, r) => ({
			input: sum.input + Number(r.input_tokens),
			output: sum.output + Number(r.output_tokens),
		}),
		{ input: 0, output: 0 },
	);
}

async function conversationTokens(id: string): Promise<number> {
	const row = await testDb.db
		.selectFrom("assistant_conversations")
		.select("tokens_used")
		.where("id", "=", id)
		.executeTakeFirstOrThrow();
	return Number(row.tokens_used);
}

dbDescribe("what an assistant step is charged", () => {
	test("once the monthly cap is spent mid-turn, the next step makes no model call and says why", () =>
		withApp(async (app) => {
			// The first step reads, so the turn would go on to a second step; a
			// triage run spends the rest of the cap while that step runs.
			const fake = createFakeModelClient([
				[
					{ type: "tool-call", id: "call-1", name: "users_list", input: {} },
					{
						type: "finish",
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
					},
				],
			]);
			const client: ModelClient = {
				async *step(req) {
					await recordUsage(testDb.db, {
						userId: null,
						purpose: "triage",
						model: "gpt-test",
						usage: { input: CAP, output: 0, cacheRead: 0, cacheWrite: 0 },
					});
					yield* fake.step(req);
				},
				listModels: async () => null,
			};
			model.client = client;
			const conv = await openConversation(app);
			conv.send({ type: "send", text: "hello", attachments: [] });
			await conv.waitFor(finished, "the turn to finish");
			expect(fake.requests).toHaveLength(1);
			expect(JSON.stringify(conv.frames)).toContain(LIMIT_TEXT["monthly-cap"]);
			conv.socket.close();
		}));

	test("a reply without usage figures is charged the maximum", () =>
		withApp(async (app) => {
			const client = createFakeModelClient([[{ type: "text", text: "Hi." }]]);
			model.client = client;
			const conv = await openConversation(app);
			conv.send({ type: "send", text: "hello", attachments: [] });
			await conv.waitFor(finished, "the turn to finish");
			const request = client.requests[0];
			if (!request) throw new Error("no model call");
			const max = maximum(request);
			expect(await usedTokens()).toEqual({ input: max.input, output: max.output });
			expect(await conversationTokens(conv.id)).toBe(max.input + max.output);
			conv.socket.close();
		}));

	test("a step stopped by Stop is charged the maximum", () =>
		withApp(async (app) => {
			const requests: StepRequest[] = [];
			const stalled: ModelClient = {
				async *step(req) {
					requests.push(req);
					yield { type: "text", text: "Thinking" };
					await new Promise<void>((resolve) =>
						req.signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					throw new ModelError("aborted");
				},
				listModels: async () => null,
			};
			model.client = stalled;
			const conv = await openConversation(app);
			conv.send({ type: "send", text: "hello", attachments: [] });
			await conv.waitFor((f) => f.type === "text.delta", "the reply to start");
			conv.send({ type: "interrupt" });
			await conv.waitFor(finished, "the turn to finish");
			const request = requests[0];
			if (!request) throw new Error("no model call");
			const max = maximum(request);
			expect(await usedTokens()).toEqual({ input: max.input, output: max.output });
			expect(await conversationTokens(conv.id)).toBe(max.input + max.output);
			conv.socket.close();
		}));
});
