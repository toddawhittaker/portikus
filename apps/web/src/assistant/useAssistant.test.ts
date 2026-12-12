import { AssistantUnavailableReason } from "@portikus/contracts";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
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
	useAssistantConversation,
} from "./useAssistant.js";

/** The conversation's socket, as `connectChatStore` hands it to the hook. */
interface FakeSocket {
	send: ReturnType<typeof vi.fn>;
	stop: ReturnType<typeof vi.fn>;
	onFrame: ((data: unknown) => void) | undefined;
}
const sockets: FakeSocket[] = [];

vi.mock("../chat/connectChatStore.js", () => ({
	connectChatStore: (
		_path: string,
		_store: unknown,
		onFrame?: (data: unknown) => void,
	) => {
		const socket: FakeSocket = {
			send: vi.fn(() => true),
			stop: vi.fn(),
			onFrame,
		};
		sockets.push(socket);
		return socket;
	},
}));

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

describe("the frames the conversation socket hands the hook", () => {
	const ID = "11111111-1111-4111-8111-111111111111";
	const frame = (body: object) => JSON.stringify({ sessionId: ID, seq: 3, ...body });
	const TEXT = ANOTHER_SIGN_IN_TEXT;

	afterEach(() => {
		setStepUpPrompt(null);
		sockets.length = 0;
	});

	function setup() {
		const resets: string[] = [];
		const view = renderHook(() =>
			useAssistantConversation(ID, (reason) => resets.push(reason)),
		);
		const feed = (data: unknown) => {
			const socket = sockets[sockets.length - 1];
			act(() => socket?.onFrame?.(data));
		};
		return { ...view, resets, feed };
	}

	/** A proof closed the socket and an answer waits for the new one's snapshot. */
	function holdAnAnswer(session: ReturnType<typeof setup>["result"]["current"]) {
		act(() => session.proofMade());
		act(() => {
			session.answer("call-1", "approve");
		});
		const socket = sockets[sockets.length - 1];
		expect(socket?.send).not.toHaveBeenCalled();
	}

	test.each([
		[
			"a whole snapshot",
			frame({ type: "snapshot", cards: [], turnRunning: false, truncated: false }),
		],
		[
			"a bare snapshot, which the store would refuse",
			JSON.stringify({ type: "snapshot" }),
		],
	])("%s frees the answer held for it", (_name, data) => {
		const { result, feed } = setup();
		holdAnAnswer(result.current);
		feed(data);
		const socket = sockets[sockets.length - 1];
		expect(socket?.send).toHaveBeenCalledWith({
			type: "permission.answer",
			id: "call-1",
			optionId: "approve",
		});
	});

	test("the refusal from another sign-in resets the card as elsewhere", () => {
		const { resets, feed } = setup();
		feed(frame({ type: "error", message: TEXT }));
		expect(resets).toEqual(["elsewhere"]);
	});

	test("an error frame without the other-sign-in words, or of another type, resets nothing", () => {
		const { resets, feed } = setup();
		feed(frame({ type: "error", message: "Something else." }));
		feed(frame({ type: "message", message: TEXT }));
		feed(frame({ type: "error" }));
		expect(resets).toEqual([]);
	});

	test("a step-up refusal asks for a proof, and the answer follows on the reopened socket", async () => {
		const { result, feed } = setup();
		setStepUpPrompt(async () => true);
		act(() => {
			result.current.answer("call-1", "approve", "users_delete");
		});
		const socket = sockets[sockets.length - 1];
		expect(socket?.send).toHaveBeenCalledTimes(1);
		feed(frame({ type: "error", message: "x", code: "STEP_UP_REQUIRED" }));
		// The proof closes the socket: a new one opens and the answer waits for its snapshot.
		await vi.waitFor(() => expect(sockets).toHaveLength(2));
		expect(socket?.stop).toHaveBeenCalled();
		const reopened = sockets[1];
		expect(reopened?.send).not.toHaveBeenCalled();
		feed(frame({ type: "snapshot", cards: [], turnRunning: false, truncated: false }));
		expect(reopened?.send).toHaveBeenCalledWith({
			type: "permission.answer",
			id: "call-1",
			optionId: "approve",
			confirmation: "users_delete",
		});
	});

	test("a step-up refusal the person cancels resets the card as cancelled", async () => {
		const { result, resets, feed } = setup();
		setStepUpPrompt(async () => false);
		act(() => {
			result.current.answer("call-1", "approve");
		});
		feed(frame({ type: "error", message: "x", code: "STEP_UP_REQUIRED" }));
		await vi.waitFor(() => expect(resets).toEqual(["cancelled"]));
	});

	test("an error frame with another code is not a step-up refusal", async () => {
		const { result, resets, feed } = setup();
		let asked = 0;
		setStepUpPrompt(async () => {
			asked += 1;
			return true;
		});
		act(() => {
			result.current.answer("call-1", "approve");
		});
		feed(frame({ type: "error", message: "x", code: "OTHER" }));
		feed(frame({ type: "text", code: "STEP_UP_REQUIRED" }));
		await Promise.resolve();
		expect(asked).toBe(0);
		expect(resets).toEqual([]);
	});

	test("an error frame can be both refusals at once, as each is read on its own", async () => {
		const { result, resets, feed } = setup();
		setStepUpPrompt(async () => false);
		act(() => {
			result.current.answer("call-1", "approve");
		});
		feed(frame({ type: "error", message: TEXT, code: "STEP_UP_REQUIRED" }));
		await vi.waitFor(() => expect(resets).toEqual(["elsewhere", "cancelled"]));
	});

	test("malformed, binary and unknown frames do nothing", async () => {
		const { result, resets, feed } = setup();
		let asked = 0;
		setStepUpPrompt(async () => {
			asked += 1;
			return true;
		});
		holdAnAnswer(result.current);
		for (const data of [
			"not json",
			'"snapshot" {',
			`${TEXT} {`,
			"STEP_UP_REQUIRED {",
			new ArrayBuffer(2),
			42,
			null,
			"null",
			"[]",
			JSON.stringify({ type: "no.such.frame", note: "snapshot" }),
			JSON.stringify({ type: "text", text: "snapshot" }),
			JSON.stringify({ type: 7 }),
		])
			feed(data);
		await Promise.resolve();
		const socket = sockets[sockets.length - 1];
		expect(socket?.send).not.toHaveBeenCalled();
		expect(resets).toEqual([]);
		expect(asked).toBe(0);
	});
});
