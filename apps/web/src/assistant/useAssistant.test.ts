import { AssistantUnavailableReason } from "@portikus/contracts";
import { afterEach, describe, expect, test } from "vitest";
import { ApiError } from "../api/request.js";
import { setStepUpPrompt } from "../api/stepUpPrompt.js";
import {
	assistantSession,
	isNotEnabled,
	isStepUpRefusal,
	notEnabledText,
} from "./useAssistant.js";

test("only the server's AI_NOT_ENABLED code reads as not enabled", () => {
	expect(
		isNotEnabled(
			new ApiError(409, "The built-in AI is switched off.", "AI_NOT_ENABLED"),
		),
	).toBe(true);
	expect(
		isNotEnabled(new ApiError(403, "The assistant is not enabled.", "FORBIDDEN")),
	).toBe(false);
	expect(isNotEnabled(new Error("not enabled"))).toBe(false);
});

test("every reason has its own browser line", () => {
	const lines = AssistantUnavailableReason.options.map((reason) =>
		notEnabledText({ enabled: false, reason }),
	);
	expect(new Set(lines).size).toBe(lines.length);
	for (const line of lines) expect(line).toMatch(/assistant/i);
});

test("only an error frame with STEP_UP_REQUIRED is a step-up refusal", () => {
	const frame = (body: object) => JSON.stringify({ sessionId: "s", seq: 3, ...body });
	expect(
		isStepUpRefusal(frame({ type: "error", message: "x", code: "STEP_UP_REQUIRED" })),
	).toBe(true);
	expect(isStepUpRefusal(frame({ type: "error", message: "STEP_UP_REQUIRED" }))).toBe(
		false,
	);
	expect(isStepUpRefusal(frame({ type: "text", code: "STEP_UP_REQUIRED" }))).toBe(
		false,
	);
	expect(isStepUpRefusal("STEP_UP_REQUIRED {")).toBe(false);
	expect(isStepUpRefusal(new ArrayBuffer(2))).toBe(false);
});

describe("a refused approval (SPEC.md section 5.3)", () => {
	afterEach(() => setStepUpPrompt(null));

	test("is sent again, unchanged, after the proof", async () => {
		const sent: unknown[] = [];
		const session = assistantSession((message) => sent.push(message) > 0);
		setStepUpPrompt(async () => true);
		session.answer("call-1", "approve", "users_delete");
		await expect(session.answerAfterStepUp()).resolves.toBe(true);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toEqual(sent[0]);
		expect(sent[0]).toEqual({
			type: "permission.answer",
			id: "call-1",
			optionId: "approve",
			confirmation: "users_delete",
		});
	});

	test("is not sent again when the proof is cancelled", async () => {
		const sent: unknown[] = [];
		const session = assistantSession((message) => sent.push(message) > 0);
		setStepUpPrompt(async () => false);
		session.answer("call-1", "approve");
		await expect(session.answerAfterStepUp()).resolves.toBe(false);
		expect(sent).toHaveLength(1);
	});

	test("with nothing to ask, nothing is sent again", async () => {
		const sent: unknown[] = [];
		const session = assistantSession((message) => sent.push(message) > 0);
		session.answer("call-1", "approve");
		await expect(session.answerAfterStepUp()).resolves.toBe(false);
		expect(sent).toHaveLength(1);
	});
});
