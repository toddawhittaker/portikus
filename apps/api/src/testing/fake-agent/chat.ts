import type { WebSocket } from "@fastify/websocket";
import {
	type ChatClientMessage,
	type ChatMessage,
	type CodingAgent,
	chatStartMode,
	isShellCommand,
	MAX_ATTACHMENTS_PER_TERMINAL,
	shellCommandText,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { noGrowth } from "./chat-growth.js";
import { fakeHandoff } from "./chat-handoff.js";
import { fakeSide } from "./chat-side.js";
import { agentLists, type FakeChatState, fakeChatState } from "./chat-state.js";
import { registerChatTestRoutes } from "./chat-test-routes.js";
import { fakeTurns } from "./chat-turns.js";
import { setCodingAgentTitle } from "./coding-agents.js";
import type { FakeAgentState } from "./state.js";

/**
 * The agent's chat socket, scripted (SPEC.md §9.7). The first `send`
 * starts one fixed turn; every attachment gets what the workspace agent's
 * chat core sends, in its order. Every frame is checked against the
 * contract before it is sent.
 */
export function registerChatRoutes(
	app: FastifyInstance,
	s: FakeAgentState,
): { chats: FakeChatState["chats"] } {
	const { terminals } = s;
	const state = fakeChatState(s);
	const { chatOf, emit, record } = state;
	const { runScriptedTurn, runClaudeMcpTurn, runCodexTurn, answer } = fakeTurns(state);

	const handoffApi = fakeHandoff({
		chatOf,
		emit,
		record,
		cwdOf: (id) => terminals.get(id)?.cwd,
		filesForKey: s.filesForKey,
	});
	const { handoff } = handoffApi;

	const side = fakeSide({
		socketsOf: (id) => chatOf(id).sockets,
		sendCommands: (id) => {
			const chat = chatOf(id);
			emit(id, chat.sockets, {
				type: "commands",
				commands: side.commandsFor(id, chat.commands),
			});
		},
	});

	function handle(
		id: string,
		key: string,
		message: ChatClientMessage,
		from: WebSocket,
	): void {
		const chat = chatOf(id);
		if (handoff(id, key, message, from)) return;
		if (side.handle(id, message)) return;
		switch (message.type) {
			case "send": {
				// Claude Code's /rename retitles the session; the host reads it back after the result.
				const renamed = /^\/rename\s+(.+)$/s.exec(message.text.trim());
				if (renamed?.[1]) {
					record(id, chat.sockets, { type: "turn.started", at: Date.now() });
					record(id, chat.sockets, {
						type: "message",
						id: `m-user-${chat.seq}`,
						role: "user",
						markdown: message.text,
					});
					record(id, chat.sockets, {
						type: "message",
						id: `m-reply-${chat.seq}`,
						role: "assistant",
						markdown: `Session renamed to: ${renamed[1]}`,
					});
					record(id, chat.sockets, {
						type: "turn.finished",
						at: Date.now(),
						status: "done",
					});
					setCodingAgentTitle(s, key, id, renamed[1]);
					return;
				}
				// Claude Code's /clear starts a new session; the host sends a fresh snapshot.
				if (message.text.trim() === "/clear") {
					side.clear(id);
					chat.history = [];
					chat.decisions.clear();
					chat.growth = noGrowth();
					emit(id, chat.sockets, {
						type: "snapshot",
						cards: chat.openCards,
						turnRunning: false,
						truncated: false,
					});
					emit(id, chat.sockets, {
						type: "settings",
						agent: chat.agent,
						...chat.settings,
					});
					return;
				}
				// A `!` command runs on the host with no turn; this one "prints" its own text.
				if (isShellCommand(message.text)) {
					const shell = {
						type: "shell",
						id: `sh-${chat.seq}`,
						command: shellCommandText(message.text),
						exitCode: null,
						truncated: false,
					};
					emit(id, chat.sockets, { ...shell, output: "", state: "running" });
					record(id, chat.sockets, {
						...shell,
						output: `ran ${shell.command}\n`,
						exitCode: 0,
						state: "done",
					});
					return;
				}
				const user: ChatMessage = {
					id: `m-user-${chat.seq}`,
					role: "user",
					markdown: message.text,
				};
				const first = !chat.started;
				chat.started = true;
				record(id, chat.sockets, { type: "turn.started", at: Date.now() });
				record(id, chat.sockets, { type: "message", ...user });
				if (chat.agent === "claude" && message.text.trim() === "demo mcp") {
					runClaudeMcpTurn(id);
					return;
				}
				if (first) {
					if (chat.agent === "codex") runCodexTurn(id);
					else runScriptedTurn(id);
					return;
				}
				record(id, chat.sockets, {
					type: "message",
					id: `m-reply-${chat.seq}`,
					role: "assistant",
					markdown: "This is a canned reply.",
				});
				record(id, chat.sockets, {
					type: "turn.finished",
					at: Date.now(),
					status: "done",
				});
				return;
			}
			case "permission.answer":
			case "question.answer":
				answer(id, message);
				return;
			case "set": {
				// As the host does: a model without Auto takes a chat in Auto to Ask.
				const mode =
					message.mode ??
					(message.model !== undefined && chat.settings.mode === "auto"
						? chatStartMode(chat.models, message.model)
						: chat.settings.mode);
				const failure = chat.settingsFailure;
				chat.settingsFailure = null;
				chat.settings = {
					model: message.model ?? chat.settings.model,
					effort:
						(failure === null ? message.effort : undefined) ?? chat.settings.effort,
					mode,
				};
				// As the host does: what was taken goes to every browser, the error
				// to the one that asked.
				emit(id, chat.sockets, {
					type: "settings",
					agent: chat.agent,
					...chat.settings,
				});
				if (failure !== null) emit(id, [from], { type: "error", message: failure });
				return;
			}
			case "signIn.check":
				chat.signIn = chat.signInAfterCheck ?? chat.signIn ?? "unknown";
				emit(id, chat.sockets, { type: "signIn", state: chat.signIn });
				return;
			case "rename":
				setCodingAgentTitle(s, key, id, message.title);
				// The answer goes to the asker alone, with no seq, as the host sends it.
				from.send(JSON.stringify({ type: "rename.result", ok: true }));
				return;
			case "interrupt":
				record(id, chat.sockets, {
					type: "turn.finished",
					at: Date.now(),
					status: "interrupted",
				});
				return;
		}
	}

	/** What the host sends one new attachment, in the host's order. */
	function attach(id: string, socket: WebSocket): void {
		const chat = chatOf(id);
		const to = [socket];
		emit(id, to, {
			type: "snapshot",
			cards: chat.openCards,
			turnRunning: chat.turnRunning,
			truncated: false,
		});
		for (const event of chat.history) emit(id, to, event);
		// After the history, as the host sends them: one per decision whose tool call it shows.
		for (const event of chat.history) {
			const decision =
				event.type === "tool.started"
					? chat.decisions.get(String(event.id))
					: undefined;
			if (decision) emit(id, to, { type: "card.resolved", id: event.id, decision });
		}
		// The side conversation lasts across attachments (SPEC.md §10.2).
		for (const line of side.replay(id)) socket.send(line);
		if (chat.review) emit(id, to, { type: "handoff.review", review: chat.review });
		emit(id, to, { type: "models", models: chat.models });
		emit(id, to, { type: "modes", modes: chat.modes });
		emit(id, to, { type: "settings", agent: chat.agent, ...chat.settings });
		emit(id, to, { type: "rules", rules: chat.rules });
		emit(id, to, { type: "commands", commands: side.commandsFor(id, chat.commands) });
		emit(id, to, { type: "mcp", servers: chat.mcp });
		if (chat.signIn) emit(id, to, { type: "signIn", state: chat.signIn });
		if (chat.context) emit(id, to, state.contextEvent(chat));
	}

	app.get(
		"/terminals/:id/chat",
		{
			websocket: true,
			// The workspace agent holds an attach until the chat's host listens.
			preValidation: async (request) => {
				const id = (request.params as { id: string }).id;
				const wait = (state.chats.get(id)?.listensAt ?? 0) - Date.now();
				if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
			},
		},
		(socket: WebSocket, request: FastifyRequest) => {
			const id = (request.params as { id: string }).id;
			if (!terminals.has(id)) {
				socket.close(4404, "no such terminal");
				return;
			}
			const chat = chatOf(id);
			if (chat.sockets.size >= MAX_ATTACHMENTS_PER_TERMINAL) {
				socket.close(1008, "ATTACHMENT_LIMIT");
				return;
			}
			chat.sockets.add(socket);
			socket.on("close", () => chat.sockets.delete(socket));
			socket.on("message", (data: Buffer) => {
				const text = data.toString();
				chat.received.push(text);
				try {
					handle(id, s.keyOf(request), JSON.parse(text) as ChatClientMessage, socket);
				} catch {
					// A frame the script cannot read is ignored, like an unknown type.
				}
			});
			attach(id, socket);
		},
	);

	// Swap the chat's agent as the workspace agent does (SPEC.md §10.8): the
	// host is replaced, so every attachment closes; the history stays, with
	// the divider, and the new agent's settings and lists follow on attach.
	app.post("/terminals/:id/chat-agent", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const terminal = terminals.get(id);
		if (!terminal) {
			return reply
				.status(404)
				.send({ error: { code: "TERMINAL_NOT_FOUND", message: "no such terminal" } });
		}
		const chat = chatOf(id);
		const body = request.body as {
			agent: CodingAgent;
			institutionalEnv?: Record<string, string>;
			previousInstitutionalEnv?: Record<string, string>;
		};
		const to = body.agent;
		const { droppedTurns, delayMs, refuse, listenDelayMs } = chat.swap;
		if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
		if (typeof refuse === "string") {
			return reply.status(409).send({ error: { code: refuse, message: "refused" } });
		}
		if (refuse || chat.openCards.length > 0) {
			return reply.status(409).send({
				error: { code: "CHAT_BUSY", message: "the chat cannot switch agents now" },
			});
		}
		const from = chat.agent;
		chat.history.push({ type: "handoff", from, to, droppedTurns });
		// The new agent's host asks about its own sign-in.
		Object.assign(chat, {
			agent: to,
			started: false,
			// The new agent's host starts its own count.
			growth: noGrowth(),
			signIn: null,
			signInAfterCheck: null,
			...agentLists(to),
		});
		// The key the swap brought replaces the old agent's, as on the agent.
		const { institutionalEnv: _old, ...rest } = terminal;
		terminals.set(id, {
			...rest,
			agent: to,
			...(body.institutionalEnv ? { institutionalEnv: body.institutionalEnv } : {}),
			...(body.previousInstitutionalEnv
				? { previousInstitutionalEnv: body.previousInstitutionalEnv }
				: {}),
		});
		side.clear(id);
		chat.listensAt = Date.now() + listenDelayMs;
		for (const peer of chat.sockets) peer.close(1000, "chat closed");
		return reply.status(204).send();
	});

	side.routes(app);
	registerChatTestRoutes(app, { ...state, side, handoff: handoffApi });
	return { chats: state.chats };
}
