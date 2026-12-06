import { AssistantUnavailableReason } from "@portikus/contracts";
import { afterEach, describe, expect, test } from "vitest";
import { ApiError } from "../api/request.js";
import { onStepUpProof, promptStepUp, setStepUpPrompt } from "../api/stepUpPrompt.js";
import {
	ANOTHER_SIGN_IN_TEXT,
	assistantSession,
	isAnotherSignInRefusal,
	isNotEnabled,
	isSnapshot,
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

test("only the error frame about another sign-in is that refusal", () => {
	const frame = (body: object) => JSON.stringify({ sessionId: "s", seq: 3, ...body });
	expect(ANOTHER_SIGN_IN_TEXT).toBe(
		"This card was shown in another sign-in. Ask again here.",
	);
	expect(
		isAnotherSignInRefusal(frame({ type: "error", message: ANOTHER_SIGN_IN_TEXT })),
	).toBe(true);
	expect(
		isAnotherSignInRefusal(frame({ type: "error", message: "Something else." })),
	).toBe(false);
	expect(
		isAnotherSignInRefusal(frame({ type: "message", message: ANOTHER_SIGN_IN_TEXT })),
	).toBe(false);
	expect(isAnotherSignInRefusal(`${ANOTHER_SIGN_IN_TEXT} {`)).toBe(false);
	expect(isAnotherSignInRefusal(new ArrayBuffer(2))).toBe(false);
});

test("only a snapshot frame is a snapshot", () => {
	expect(isSnapshot(JSON.stringify({ type: "snapshot", seq: 0, cards: [] }))).toBe(
		true,
	);
	expect(isSnapshot(JSON.stringify({ type: "text", text: "snapshot" }))).toBe(false);
	expect(isSnapshot('"snapshot" {')).toBe(false);
	expect(isSnapshot(new ArrayBuffer(2))).toBe(false);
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

	test("after a proof closed the socket, waits for the new socket's snapshot", async () => {
		const sent: unknown[] = [];
		let reconnects = 0;
		const session = assistantSession(
			(message) => sent.push(message) > 0,
			() => {
				reconnects += 1;
			},
		);
		const stop = onStepUpProof(() => session.proofMade());
		try {
			setStepUpPrompt(async () => true);
			session.answer("call-1", "approve", "users_delete");
			await expect(session.answerAfterStepUp()).resolves.toBe(true);
			expect(reconnects).toBe(1);
			expect(sent).toHaveLength(1);
			session.snapshotArrived();
			session.snapshotArrived();
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual(sent[0]);
		} finally {
			stop();
		}
	});

	test("an answer given just after a proof made from the card waits for the snapshot", async () => {
		const sent: unknown[] = [];
		const transport = assistantSession((message) => sent.push(message) > 0);
		transport.proofMade();
		expect(transport.answer("call-1", "approve")).toBe(true);
		expect(sent).toHaveLength(0);
		transport.snapshotArrived();
		expect(sent).toEqual([
			{ type: "permission.answer", id: "call-1", optionId: "approve" },
		]);
	});

	test("a connection given up on stops holding answers, and says one was never sent", async () => {
		const sent: unknown[] = [];
		const session = assistantSession((message) => sent.push(message) > 0);
		session.proofMade();
		expect(session.answer("call-1", "approve")).toBe(true);
		expect(sent).toHaveLength(0);
		expect(session.connectionLost()).toBe(true);
		// Nothing is held any more: a late snapshot sends nothing, and a new answer goes straight out.
		session.snapshotArrived();
		expect(sent).toHaveLength(0);
		expect(session.answer("call-2", "approve")).toBe(true);
		expect(sent).toHaveLength(1);
	});

	test("a lost connection with nothing held reports nothing, and later answers are not held", () => {
		const sent: unknown[] = [];
		const session = assistantSession((message) => sent.push(message) > 0);
		session.proofMade();
		expect(session.connectionLost()).toBe(false);
		expect(session.answer("call-1", "approve")).toBe(true);
		expect(sent).toHaveLength(1);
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

describe("the step-up prompt", () => {
	afterEach(() => setStepUpPrompt(null));

	test("tells listeners about a proof before the asker goes on, and not about a cancel", async () => {
		const order: string[] = [];
		const stop = onStepUpProof(() => order.push("listener"));
		setStepUpPrompt(async () => true);
		await promptStepUp({ kind: "window" });
		order.push("asker");
		setStepUpPrompt(async () => false);
		await promptStepUp({ kind: "window" });
		stop();
		setStepUpPrompt(async () => true);
		await promptStepUp({ kind: "window" });
		expect(order).toEqual(["listener", "asker"]);
	});
});
