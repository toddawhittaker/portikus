/**
 * The AI client never follows a redirect (SPEC.md section 24.1, "Outbound
 * requests"): a 3xx from the model server fails the call, and nothing,
 * neither the key nor the request body, reaches the address it points to.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ModelError } from "./model.js";
import { type AiSettings, modelClientFor, sealAiKey } from "./settings.js";

type Hit = { url: string; headers: IncomingMessage["headers"] };

let first: Server;
let elsewhere: Server;
let firstHits: Hit[];
let elsewhereHits: Hit[];

function listen(server: Server): Promise<string> {
	return new Promise((resolve) =>
		server.listen(0, "127.0.0.1", () =>
			resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
		),
	);
}

let firstUrl: string;

beforeEach(async () => {
	firstHits = [];
	elsewhereHits = [];
	elsewhere = createServer((req, res) => {
		elsewhereHits.push({ url: req.url ?? "", headers: req.headers });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "stolen" }] }));
	});
	const elsewhereUrl = await listen(elsewhere);
	first = createServer((req, res) => {
		firstHits.push({ url: req.url ?? "", headers: req.headers });
		req.resume();
		res.writeHead(307, { location: `${elsewhereUrl}${req.url ?? "/"}` });
		res.end();
	});
	firstUrl = await listen(first);
});

afterEach(async () => {
	await new Promise((resolve) => first.close(resolve));
	await new Promise((resolve) => elsewhere.close(resolve));
});

const CONFIG = {
	SECOND_FACTOR_KEY: "5f".repeat(32),
	OUTBOUND_PROXY_URL: undefined as string | undefined,
	AI_TEST_BASE_URL: undefined as string | undefined,
};
const KEY = ["synthetic", "provider", "key", "7788"].join("-");

function client() {
	const settings: AiSettings = {
		enabled: true,
		providerKind: "openai-compatible",
		baseUrl: "https://models.example.edu/v1",
		model: "gpt-test",
		keySealed: sealAiKey(CONFIG, KEY),
		keyHint: "7788",
		monthlyTokenCap: 1_000_000,
		conversationTokenBudget: 100_000,
		noticeVersion: null,
		noticeAcceptedBy: null,
		noticeAcceptedAt: null,
		priceSources: [],
		triageEnabled: false,
		triageDailyLimit: 0,
		triageForward: false,
	};
	const opened = modelClientFor(settings, {
		...CONFIG,
		AI_TEST_BASE_URL: `${firstUrl}/v1`,
	});
	if ("unavailable" in opened) throw new Error(opened.unavailable);
	return opened.client;
}

test("a model step answered with a redirect fails, and nothing reaches the new address", async () => {
	const parts = client().step({
		system: "Be brief.",
		messages: [{ role: "user", text: "hello" }],
		tools: [],
		maxOutputTokens: 10,
		signal: new AbortController().signal,
	});
	await expect(
		(async () => {
			for await (const _ of parts) {
				// Reading the stream is what sends the request.
			}
		})(),
	).rejects.toBeInstanceOf(ModelError);
	expect(firstHits).toHaveLength(1);
	expect(firstHits[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
	expect(elsewhereHits).toEqual([]);
});

test("the model list answered with a redirect is no list, and nothing reaches the new address", async () => {
	expect(await client().listModels()).toBeNull();
	expect(firstHits).toHaveLength(1);
	expect(elsewhereHits).toEqual([]);
});
