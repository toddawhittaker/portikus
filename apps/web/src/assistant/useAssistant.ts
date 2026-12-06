/**
 * The assistant's server calls and its conversation socket. The socket
 * speaks the student chat's wire events (packages/contracts assistant.ts),
 * so the chat store reads them as they are.
 */
import {
	AssistantClientMessage,
	AssistantStatus,
	type AssistantUnavailableReason,
	ConversationList,
	ConversationSummary,
	type CreateConversationRequest,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiError, request, sendJson } from "../api/request.js";
import { onStepUpProof, promptStepUp } from "../api/stepUpPrompt.js";
import type { ChatSocket } from "../chat/chatSocket.js";
import {
	type ChatStore,
	type ChatTransport,
	createChatStore,
} from "../chat/chatStore.js";
import { connectChatStore } from "../chat/connectChatStore.js";

const CONVERSATIONS = ["assistant", "conversations"];
const STATUS = ["assistant", "status"];

function conversationSocketPath(id: string): string {
	return `/assistant/conversations/${id}/socket`;
}

/** Newest first, by last use. */
function newestFirst(
	conversations: readonly ConversationSummary[],
): ConversationSummary[] {
	return [...conversations].sort((a, b) =>
		b.lastActiveAt.localeCompare(a.lastActiveAt),
	);
}

/** Only the caller's own conversations come back (SPEC.md section 24). */
export function useConversations(enabled: boolean) {
	return useQuery({
		queryKey: CONVERSATIONS,
		queryFn: async () =>
			newestFirst(
				(await request(ConversationList, "/assistant/conversations")).conversations,
			),
		enabled,
	});
}

export function useCreateConversation() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (body: CreateConversationRequest) =>
			sendJson(ConversationSummary, "/assistant/conversations", body),
		onSettled: () => client.invalidateQueries({ queryKey: CONVERSATIONS }),
	});
}

export function useDeleteConversation() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (id: string) =>
			request(z.undefined(), `/assistant/conversations/${id}`, { method: "DELETE" }),
		onSettled: () => client.invalidateQueries({ queryKey: CONVERSATIONS }),
	});
}

export function useAssistantStatus(enabled: boolean) {
	return useQuery({
		queryKey: STATUS,
		queryFn: () => request(AssistantStatus, "/assistant/status"),
		enabled,
	});
}

/** The plain line for each reason the assistant cannot be used. */
const NOT_ENABLED_TEXT: Record<AssistantUnavailableReason, string> = {
	off: "The assistant is turned off for this site.",
	incomplete: "The assistant is not set up yet, so it cannot answer.",
	"no-key": "The assistant has no AI key yet, so it cannot answer.",
	"key-unreadable":
		"The assistant's AI key needs to be entered again, so it cannot answer.",
	notice:
		"The assistant waits for an administrator to accept the notice about what it sends.",
	"monthly-cap":
		"The assistant has used this month's token allowance. It works again next month.",
};

export function notEnabledText(status: AssistantStatus): string {
	return status.reason ? NOT_ENABLED_TEXT[status.reason] : NOT_ENABLED_TEXT.off;
}

/** The server refuses to start a conversation this way when the assistant was turned off since the status check. */
export function isNotEnabled(error: unknown): boolean {
	return error instanceof ApiError && error.code === "AI_NOT_ENABLED";
}

export interface AssistantConversation {
	store: ChatStore;
	/** Answers an approval card, with the typed confirmation a destructive one asks for. */
	answer: (id: string, optionId: string, confirmation?: string) => boolean;
	/**
	 * The server refused an approval for want of a step-up proof (SPEC.md
	 * 5.3): ask for one and send the same answer again. Resolves false when
	 * the answer will not be sent again, so the card can be answered afresh.
	 */
	answerAfterStepUp: () => Promise<boolean>;
	/**
	 * A proof gave the session a new ID, so the server closed this socket
	 * (SPEC.md 5.3): reconnect, and hold answers until the new socket's
	 * snapshot has shown the cards again.
	 */
	proofMade: () => void;
	/** A socket's snapshot arrived: send the answer held since a proof, if any. */
	snapshotArrived: () => void;
	/**
	 * The connection was given up on, so no snapshot is coming: stop holding
	 * answers. True when an answer was being held, which was never sent.
	 */
	connectionLost: () => boolean;
}

/**
 * Why a card was given fresh buttons: its answer was not sent again, was
 * never sent, or the server would not take it from this sign-in.
 */
export type AnswerResetReason = "cancelled" | "lost" | "elsewhere";

/**
 * What the server says when an approval comes from a sign-in that did not
 * show the card; the card stays open (SPEC.md section 20.5, "Cards").
 */
export const ANOTHER_SIGN_IN_TEXT =
	"This card was shown in another sign-in. Ask again here.";

/** The refusal of an approval that came from a sign-in that did not show the card. */
export function isAnotherSignInRefusal(data: unknown): boolean {
	if (typeof data !== "string" || !data.includes(ANOTHER_SIGN_IN_TEXT)) return false;
	try {
		const frame: unknown = JSON.parse(data);
		return (
			typeof frame === "object" &&
			frame !== null &&
			"type" in frame &&
			frame.type === "error" &&
			"message" in frame &&
			frame.message === ANOTHER_SIGN_IN_TEXT
		);
	} catch {
		return false;
	}
}

/** An approval the server refused because the 30-minute window is closed. */
export function isStepUpRefusal(data: unknown): boolean {
	if (typeof data !== "string" || !data.includes("STEP_UP_REQUIRED")) return false;
	try {
		const frame: unknown = JSON.parse(data);
		return (
			typeof frame === "object" &&
			frame !== null &&
			"type" in frame &&
			frame.type === "error" &&
			"code" in frame &&
			frame.code === "STEP_UP_REQUIRED"
		);
	} catch {
		return false;
	}
}

/** True for the snapshot frame a socket starts with. */
export function isSnapshot(data: unknown): boolean {
	if (typeof data !== "string" || !data.includes('"snapshot"')) return false;
	try {
		const frame: unknown = JSON.parse(data);
		return (
			typeof frame === "object" &&
			frame !== null &&
			"type" in frame &&
			frame.type === "snapshot"
		);
	} catch {
		return false;
	}
}

/**
 * Wrap a transport so the store's own actions and the approval answer both
 * reach it checked against the assistant's narrower message set.
 * `reconnect` opens a new socket.
 */
export function assistantSession(
	transport: ChatTransport,
	reconnect: () => void = () => {},
): AssistantConversation {
	const deliver = (message: unknown) => {
		const parsed = AssistantClientMessage.safeParse(message);
		return parsed.success ? transport(parsed.data) : false;
	};
	let lastAnswer: unknown = null;
	let reopening = false;
	let held = false;
	const sendAnswer = (): boolean => {
		if (!reopening) return deliver(lastAnswer);
		held = true;
		return true;
	};
	return {
		store: createChatStore(deliver),
		answer: (id, optionId, confirmation) => {
			lastAnswer = {
				type: "permission.answer",
				id,
				optionId,
				...(confirmation === undefined ? {} : { confirmation }),
			};
			return sendAnswer();
		},
		answerAfterStepUp: async () => {
			const asked = promptStepUp({ kind: "window" });
			if (lastAnswer === null || asked === null || !(await asked)) return false;
			return sendAnswer();
		},
		proofMade: () => {
			reopening = true;
			reconnect();
		},
		snapshotArrived: () => {
			reopening = false;
			if (!held) return;
			held = false;
			deliver(lastAnswer);
		},
		connectionLost: () => {
			reopening = false;
			const unsent = held;
			held = false;
			return unsent;
		},
	};
}

/**
 * One conversation's store, connected for as long as the view is mounted.
 * `onAnswerReset` runs when an approval was not sent: refused and not
 * confirmed again, or held for a snapshot that the lost connection never gave.
 */
export function useAssistantConversation(
	id: string,
	onAnswerReset: (reason: AnswerResetReason) => void = () => {},
): AssistantConversation {
	const [session] = useState(() => {
		const link: { send: ChatTransport; reconnect: () => void } = {
			send: () => false,
			reconnect: () => {},
		};
		return {
			link,
			...assistantSession(
				(message) => link.send(message),
				() => link.reconnect(),
			),
		};
	});
	const reset = useRef(onAnswerReset);
	reset.current = onAnswerReset;

	useEffect(() => {
		const { link, store } = session;
		let socket: ChatSocket;
		const open = () => {
			socket = connectChatStore(conversationSocketPath(id), store, (data) => {
				if (isSnapshot(data)) session.snapshotArrived();
				if (isAnotherSignInRefusal(data)) reset.current("elsewhere");
				if (!isStepUpRefusal(data)) return;
				void session.answerAfterStepUp().then((sent) => {
					if (!sent) reset.current("cancelled");
				});
			});
			link.send = socket.send;
		};
		link.reconnect = () => {
			socket.stop();
			open();
		};
		open();
		const stopProofs = onStepUpProof(() => session.proofMade());
		// A proof made elsewhere leaves the retry on the old cookie; once the socket gives up, no snapshot will free a held answer.
		const stopWatching = store.subscribe((state, previous) => {
			if (state.connection !== "lost" || previous.connection === "lost") return;
			if (session.connectionLost()) reset.current("lost");
		});
		return () => {
			stopProofs();
			stopWatching();
			link.send = () => false;
			link.reconnect = () => {};
			socket.stop();
		};
	}, [session, id]);

	return session;
}
