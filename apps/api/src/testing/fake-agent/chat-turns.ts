import type { ChatMessage } from "@portikus/contracts";
import {
	CLAUDE_MCP_CARD,
	CODEX_MCP_CARD,
	CODEX_PLAN_CARD,
	CODEX_QUESTION_CARD,
	ELICITATION_NOTICE,
	FINAL_MARKDOWN,
	PERMISSION_CARD,
	QUESTION_CARD,
	TINY_PNG,
} from "./chat-fixtures.js";
import type { FakeChatAnswer, FakeChatState } from "./chat-state.js";

/** The scripted turns, and how the host answers a card (SPEC.md §9.7). */
export function fakeTurns({ chatOf, emit, record }: Omit<FakeChatState, "chats">) {
	function toolRow(
		id: string,
		row: { id: string; name: string; title: string; input: unknown },
		output?: string,
	): void {
		const all = chatOf(id).sockets;
		record(id, all, { type: "tool.started", ...row });
		if (output !== undefined) {
			record(id, all, {
				type: "tool.output",
				id: row.id,
				part: { type: "text", text: output },
			});
		}
		record(id, all, { type: "tool.finished", id: row.id, isError: false });
	}

	function streamReply(id: string): void {
		const all = chatOf(id).sockets;
		for (const text of ["Looking ", "at the ", "project."]) {
			emit(id, all, { type: "text.delta", messageId: "m-turn", text });
		}
		const final: ChatMessage = {
			id: "m-turn",
			role: "assistant",
			markdown: FINAL_MARKDOWN,
		};
		record(id, all, { type: "message", ...final });
	}

	function runScriptedTurn(id: string): void {
		const chat = chatOf(id);
		const all = chat.sockets;
		streamReply(id);
		record(id, all, {
			type: "tool.started",
			id: "tool-1",
			name: "Read",
			title: "Read README.md",
			input: { file_path: "README.md" },
		});
		record(id, all, {
			type: "tool.output",
			id: "tool-1",
			part: { type: "text", text: "# README" },
		});
		record(id, all, {
			type: "tool.output",
			id: "tool-1",
			part: { type: "image", mediaType: "image/png", data: TINY_PNG },
		});
		record(id, all, { type: "tool.finished", id: "tool-1", isError: false });
		// The question card's tool call, which the conversation shows as "Asked 2 questions".
		record(id, all, {
			type: "tool.started",
			id: QUESTION_CARD.id,
			name: "AskUserQuestion",
			title: "AskUserQuestion",
			input: { questions: QUESTION_CARD.questions },
		});
		// The permission card's tool call, where the answered card leaves its decision.
		record(id, all, {
			type: "tool.started",
			id: PERMISSION_CARD.id,
			name: PERMISSION_CARD.toolName,
			title: PERMISSION_CARD.title,
			input: PERMISSION_CARD.input,
		});
		chat.openCards.push(QUESTION_CARD, PERMISSION_CARD);
		emit(id, all, { type: "question.requested", ...withoutType(QUESTION_CARD) });
		emit(id, all, { type: "permission.requested", ...withoutType(PERMISSION_CARD) });
		record(id, all, { type: "turn.finished", at: Date.now(), status: "done" });
	}

	/**
	 * What a student sends to see Claude's skill and MCP rows: a `Skill` row,
	 * an `mcp__server__tool` row with its approval card, and the notice for an
	 * MCP form the chat cannot show.
	 */
	function runClaudeMcpTurn(id: string): void {
		const chat = chatOf(id);
		const all = chat.sockets;
		toolRow(
			id,
			{ id: "skill-1", name: "Skill", title: "Skill", input: { skill: "pdf" } },
			"Launching skill: pdf",
		);
		record(id, all, {
			type: "tool.started",
			id: CLAUDE_MCP_CARD.id,
			name: CLAUDE_MCP_CARD.toolName,
			title: CLAUDE_MCP_CARD.toolName,
			input: CLAUDE_MCP_CARD.input,
		});
		chat.openCards.push(CLAUDE_MCP_CARD);
		emit(id, all, { type: "permission.requested", ...withoutType(CLAUDE_MCP_CARD) });
		record(id, all, { type: "error", message: ELICITATION_NOTICE });
		record(id, all, { type: "turn.finished", at: Date.now(), status: "done" });
	}

	/**
	 * Codex's first turn: one row of every shape the chat draws, then the
	 * MCP approval, the plan card, a question with no options and one that
	 * asks for a secret, and the notice for an MCP form it cannot show.
	 */
	function runCodexTurn(id: string): void {
		const chat = chatOf(id);
		const all = chat.sockets;
		streamReply(id);
		toolRow(
			id,
			{
				id: "cx-1",
				name: "commandExecution",
				title: "cat README.md",
				input: {
					command: "cat README.md",
					actions: [{ type: "read", path: "README.md" }],
				},
			},
			"# README",
		);
		toolRow(
			id,
			{
				id: "cx-2",
				name: "commandExecution",
				title: "rg answer src",
				input: {
					command: "rg answer src",
					actions: [{ type: "search", query: "answer", path: "src" }],
				},
			},
			"src/answer.ts:1:export const answer = 41;",
		);
		toolRow(id, {
			id: "cx-3",
			name: "fileChange",
			title: "src/answer.ts",
			input: {
				changes: [
					{
						path: "src/answer.ts",
						kind: "update",
						diff: [
							"--- a/src/answer.ts",
							"+++ b/src/answer.ts",
							"@@ -1 +1 @@",
							"-export const answer = 41;",
							"+export const answer = 42;",
							"",
						].join("\n"),
					},
				],
			},
		});
		toolRow(id, {
			id: "cx-4",
			name: "webSearch",
			title: "codex app-server",
			input: { query: "codex app-server" },
		});
		toolRow(id, {
			id: "cx-5",
			name: "imageView",
			title: "diagram.png",
			input: { path: "/home/student/diagram.png" },
		});
		toolRow(id, {
			id: "cx-6",
			name: "collabAgentToolCall",
			title: "spawnAgent",
			input: {
				tool: "spawnAgent",
				receivers: ["child-thread-1"],
				prompt: "Check the tests",
			},
		});
		toolRow(id, {
			id: "cx-7",
			name: "planSteps",
			title: "Plan",
			input: {
				steps: [
					{ step: "Read the failing test", status: "completed" },
					{ step: "Fix the answer", status: "inProgress" },
					{ step: "Run the tests", status: "pending" },
				],
			},
		});
		// The MCP call waits on its card, which shares the call's id.
		record(id, all, {
			type: "tool.started",
			id: CODEX_MCP_CARD.id,
			name: CODEX_MCP_CARD.toolName,
			title: CODEX_MCP_CARD.title,
			input: CODEX_MCP_CARD.input,
		});
		record(id, all, {
			type: "tool.started",
			id: CODEX_PLAN_CARD.id,
			name: "plan",
			title: "Plan",
			input: { plan: CODEX_PLAN_CARD.plan ?? "" },
		});
		chat.openCards.push(CODEX_MCP_CARD, CODEX_PLAN_CARD, CODEX_QUESTION_CARD);
		emit(id, all, { type: "permission.requested", ...withoutType(CODEX_MCP_CARD) });
		emit(id, all, { type: "permission.requested", ...withoutType(CODEX_PLAN_CARD) });
		emit(id, all, { type: "question.requested", ...withoutType(CODEX_QUESTION_CARD) });
		record(id, all, { type: "error", message: ELICITATION_NOTICE });
		record(id, all, { type: "turn.finished", at: Date.now(), status: "done" });
	}

	function answer(id: string, message: FakeChatAnswer): void {
		const chat = chatOf(id);
		const card = chat.openCards.find((one) => one.id === message.id);
		// The first answer wins; a late one is dropped.
		if (!card) return;
		// As the host does, ignore an option the card does not offer and keep it open.
		if (
			card.type === "permission" &&
			message.type === "permission.answer" &&
			!card.options.some((option) => option.id === message.optionId)
		) {
			return;
		}
		chat.openCards = chat.openCards.filter((one) => one.id !== message.id);
		chat.answers.push(message);
		const decision =
			message.type === "permission.answer" && card.type === "permission"
				? card.options.find((option) => option.id === message.optionId)?.decision
				: undefined;
		if (decision) chat.decisions.set(message.id, decision);
		emit(id, chat.sockets, {
			type: "card.resolved",
			id: message.id,
			...(decision ? { decision } : {}),
		});
		// The plan's row ends with its answer, as on the real host.
		if (card.id === CODEX_PLAN_CARD.id) {
			record(id, chat.sockets, { type: "tool.finished", id: card.id, isError: false });
		}
		// Only a question with a tool row (Claude's) has a result to show.
		if (message.type === "question.answer" && card.id === QUESTION_CARD.id) {
			record(id, chat.sockets, {
				type: "tool.output",
				id: message.id,
				part: { type: "text", text: questionResultText(message.answers) },
			});
			record(id, chat.sockets, {
				type: "tool.finished",
				id: message.id,
				isError: false,
			});
		}
	}

	return { runScriptedTurn, runClaudeMcpTurn, runCodexTurn, answer };
}

/** The tool result Claude Code writes for AskUserQuestion: `"question"="answer"` pairs. */
function questionResultText(answers: Record<string, string>): string {
	const pairs = Object.entries(answers).map(
		([question, answer]) => `"${question}"="${answer}"`,
	);
	return pairs.length > 0
		? `Your questions have been answered: ${pairs.join(", ")}. You can now continue with these answers in mind.`
		: "The user did not answer the questions.";
}

function withoutType<T extends { type: string }>(card: T): Omit<T, "type"> {
	const { type: _type, ...rest } = card;
	return rest;
}
