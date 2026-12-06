import { createTestDb, dbDescribe, type TestDb } from "@portikus/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { StepRequest } from "../ai/model.js";
import { recordUsage } from "../ai/usage.js";
import { admitPaidCall, chargeFor } from "./budget.js";

const REQUEST: StepRequest = {
	system: "Sé brief.",
	messages: [{ role: "user", text: "héllo" }],
	tools: [],
	maxOutputTokens: 300,
	signal: AbortSignal.timeout(1000),
};

test("a reported usage is charged as reported", () => {
	const usage = { input: 12, output: 3, cacheRead: 4, cacheWrite: 1 };
	expect(chargeFor(usage, REQUEST)).toEqual(usage);
});

test("no usage is charged the maximum: the request's UTF-8 bytes plus its output limit (SPEC.md 20.5)", () => {
	const bytes = Buffer.byteLength(
		JSON.stringify({
			system: REQUEST.system,
			messages: REQUEST.messages,
			tools: REQUEST.tools,
			maxOutputTokens: REQUEST.maxOutputTokens,
		}),
		"utf8",
	);
	// Accented letters are two bytes each, so bytes, not characters, are counted.
	expect(bytes).toBeGreaterThan(
		JSON.stringify({
			system: REQUEST.system,
			messages: REQUEST.messages,
			tools: REQUEST.tools,
			maxOutputTokens: REQUEST.maxOutputTokens,
		}).length,
	);
	expect(chargeFor(null, REQUEST)).toEqual({
		input: bytes,
		output: 300,
		cacheRead: 0,
		cacheWrite: 0,
	});
});

let testDb: TestDb;

beforeAll(async () => {
	testDb = await createTestDb();
});

afterAll(async () => {
	await testDb.close();
});

beforeEach(async () => {
	await testDb.truncate();
});

dbDescribe("admitPaidCall", () => {
	async function use(tokens: number): Promise<void> {
		await recordUsage(testDb.db, {
			userId: null,
			purpose: "triage",
			model: "m",
			usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	}

	test("admits a call below the cap and refuses one once the cap is reached", async () => {
		await use(99);
		expect(await admitPaidCall(testDb.db, { monthlyTokenCap: 100 })).toBe(true);
		await use(1);
		expect(await admitPaidCall(testDb.db, { monthlyTokenCap: 100 })).toBe(false);
		await use(50);
		expect(await admitPaidCall(testDb.db, { monthlyTokenCap: 100 })).toBe(false);
	});
});
