import { describe, expect, test } from "vitest";
import {
	AGENT_KEY_UPLOAD_MAX_BYTES,
	AgentKeyList,
	AgentKeyProvider,
	AgentKeyRow,
	AgentKeyUploadRequest,
	AgentKeyUploadResult,
} from "./agent-keys.js";

const row = {
	userId: "7b0f0d0e-6a38-4a52-8d0c-2f1f1b8d1a11",
	email: "ada@example.edu",
	name: "Ada Lovelace",
	provider: "anthropic",
	keyHint: "wxyz",
	issuedAt: "2026-12-08T10:00:00.000Z",
};

describe("agent key contracts", () => {
	test("only the two providers are offered", () => {
		expect(AgentKeyProvider.options).toEqual(["anthropic", "openai"]);
		expect(AgentKeyProvider.safeParse("gemini").success).toBe(false);
	});

	test("a listed key shows a four-character hint and no secret", () => {
		expect(AgentKeyList.parse({ keys: [row] }).keys[0]).toEqual(row);
		expect(AgentKeyRow.safeParse({ ...row, keyHint: "abcde" }).success).toBe(false);
		expect(AgentKeyRow.safeParse({ ...row, userId: "not-a-uuid" }).success).toBe(false);
	});

	test("an upload names a provider and carries the file's text, within the size cap", () => {
		expect(
			AgentKeyUploadRequest.parse({ provider: "openai", csv: "login,key\n" }),
		).toEqual({
			provider: "openai",
			csv: "login,key\n",
		});
		expect(
			AgentKeyUploadRequest.safeParse({
				provider: "openai",
				csv: "x".repeat(AGENT_KEY_UPLOAD_MAX_BYTES + 1),
			}).success,
		).toBe(false);
		expect(
			AgentKeyUploadRequest.safeParse({ provider: "other", csv: "" }).success,
		).toBe(false);
		expect(
			AgentKeyUploadRequest.safeParse({ provider: "openai", csv: "", extra: 1 })
				.success,
		).toBe(false);
	});

	test("an upload result has one row per record, a hint only when stored", () => {
		const parsed = AgentKeyUploadResult.parse({
			rows: [
				{ line: 2, login: "ada", outcome: "issued", keyHint: "wxyz", reason: null },
				{
					line: 3,
					login: "bob",
					outcome: "refused",
					keyHint: null,
					reason: "No such student.",
				},
			],
		});
		expect(parsed.rows.map((r) => r.outcome)).toEqual(["issued", "refused"]);
		expect(
			AgentKeyUploadResult.safeParse({
				rows: [
					{ line: 0, login: "x", outcome: "issued", keyHint: "wxyz", reason: null },
				],
			}).success,
		).toBe(false);
	});
});
