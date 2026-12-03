import type { WebSocket } from "@fastify/websocket";
import {
	CHAT_START_SETTINGS,
	type ChatCardDecision,
	type ChatClientMessage,
	type ChatCommand,
	type ChatEffort,
	type ChatMcpServer,
	type ChatModeInfo,
	type ChatModelInfo,
	type ChatOpenCard,
	type ChatPermissionMode,
	ChatServerEvent,
	type ChatSessionRule,
	type ChatSignIn,
	type CodingAgent,
	chatStartMode,
	type HandoffReview,
} from "@portikus/contracts";
import {
	CLAUDE_MODES,
	CODEX_COMMANDS,
	CODEX_MODELS,
	CODEX_MODES,
	DEFAULT_COMMANDS,
	DEFAULT_MCP,
	DEFAULT_MODELS,
	EARLIER_TURN_AT,
} from "./chat-fixtures.js";
import type { FakeAgentState } from "./state.js";

/** What a test reads back: one answer, as the browser sent it. */
export type FakeChatAnswer = Extract<
	ChatClientMessage,
	{ type: "permission.answer" | "question.answer" }
>;

export interface FakeChat {
	/** The agent the terminal was created for; it decides the scripted turn and the lists. */
	agent: CodingAgent;
	seq: number;
	started: boolean;
	/** Whether a main turn has started and not finished; the snapshot says so on attach. */
	turnRunning: boolean;
	/** Finished history, replayed to each later attachment as events (SPEC.md §9.7). */
	history: Record<string, unknown>[];
	openCards: ChatOpenCard[];
	answers: FakeChatAnswer[];
	/** What the student answered on each permission card, by tool call id; replayed on attach. */
	decisions: Map<string, ChatCardDecision>;
	received: string[];
	settings: { model: string; effort: ChatEffort; mode: ChatPermissionMode };
	/** The session rules in force; the scripted host never adds one. */
	rules: ChatSessionRule[];
	commands: ChatCommand[];
	/** The models on offer; sent on attach, before the settings. */
	models: ChatModelInfo[];
	modes: ChatModeInfo[];
	mcp: ChatMcpServer[];
	/** What the host says of the student's sign-in; null sends nothing, as an older host. */
	signIn: ChatSignIn | null;
	/** What a Check again finds, as a test set it; null finds the same again. */
	signInAfterCheck: ChatSignIn | null;
	/** The last `context` event body a test set; sent on attach. */
	context: Record<string, unknown> | null;
	sockets: Set<WebSocket>;
	/** How the next agent swap goes, as a test set it. */
	/** `refuse` true answers CHAT_BUSY; a string answers with that code. */
	swap: { droppedTurns: number; delayMs: number; refuse: boolean | string };
	/** The handoff note waiting for review (SPEC.md §10.8). */
	review: HandoffReview | null;
}

export type Send = (
	id: string,
	to: Iterable<WebSocket>,
	event: Record<string, unknown>,
) => void;

/** What a chat of each agent starts with and offers (SPEC.md §10.8). */
export function agentLists(agent: CodingAgent) {
	const codex = agent === "codex";
	const models = codex ? CODEX_MODELS : DEFAULT_MODELS;
	return {
		settings: codex
			? { model: "gpt-5.5", effort: "medium" as ChatEffort, mode: "onRequest" as const }
			: {
					model: CHAT_START_SETTINGS.model,
					effort: CHAT_START_SETTINGS.effort,
					mode: chatStartMode(models, CHAT_START_SETTINGS.model),
				},
		commands: codex ? CODEX_COMMANDS : DEFAULT_COMMANDS,
		models,
		modes: codex ? CODEX_MODES : CLAUDE_MODES,
	};
}

/** Each terminal's scripted chat, and how its events are numbered, checked and kept. */
export function fakeChatState(s: FakeAgentState) {
	const chats = new Map<string, FakeChat>();

	function chatOf(id: string): FakeChat {
		let chat = chats.get(id);
		if (!chat) {
			const agent = s.terminals.get(id)?.agent === "codex" ? "codex" : "claude";
			chat = {
				agent,
				seq: 0,
				started: false,
				turnRunning: false,
				history: [
					{ type: "turn.started", at: EARLIER_TURN_AT },
					{
						type: "message",
						id: "m-old-user",
						role: "user",
						markdown: "Earlier question",
					},
					{
						type: "message",
						id: "m-old-assistant",
						role: "assistant",
						markdown: "Earlier answer",
					},
					{ type: "turn.finished", at: EARLIER_TURN_AT + 4000, status: "done" },
				],
				openCards: [],
				answers: [],
				decisions: new Map(),
				received: [],
				rules: [],
				...agentLists(agent),
				mcp: DEFAULT_MCP,
				signIn: null,
				signInAfterCheck: null,
				context: null,
				sockets: new Set(),
				swap: { droppedTurns: 0, delayMs: 0, refuse: false },
				review: null,
			};
			chats.set(id, chat);
		}
		return chat;
	}

	/** Build an event, check it against the contract, and send it to the given sockets. */
	const emit: Send = (id, to, event) => {
		const chat = chatOf(id);
		chat.seq += 1;
		const frame = JSON.stringify(
			ChatServerEvent.parse({ ...event, sessionId: id, seq: chat.seq }),
		);
		for (const peer of to) {
			if (peer.readyState === peer.OPEN) peer.send(frame);
		}
	};

	/** Send an event to the sockets and keep it for later attachments. */
	const record: Send = (id, to, event) => {
		const chat = chatOf(id);
		// As the host does, a turn runs from its start to its finish.
		if (event.type === "turn.started") chat.turnRunning = true;
		if (event.type === "turn.finished") chat.turnRunning = false;
		chat.history.push(event);
		emit(id, to, event);
	};

	return { chats, chatOf, emit, record };
}

export type FakeChatState = ReturnType<typeof fakeChatState>;
