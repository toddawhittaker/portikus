import type {
	ChatCommand,
	ChatMcpServer,
	ChatModelInfo,
	ChatSignIn,
} from "@portikus/contracts";
import type { FastifyInstance } from "fastify";
import type { fakeHandoff } from "./chat-handoff.js";
import type { fakeSide } from "./chat-side.js";
import type { FakeChat, FakeChatState } from "./chat-state.js";

interface ChatTestRouteDeps extends FakeChatState {
	side: ReturnType<typeof fakeSide>;
	handoff: ReturnType<typeof fakeHandoff>;
}

/** The routes a test uses to steer the scripted chat and read back what it was sent. */
export function registerChatTestRoutes(
	app: FastifyInstance,
	deps: ChatTestRouteDeps,
): void {
	const { chats, chatOf, emit, record, setContext, side } = deps;
	const { auto: autoHandoff, editNote, failNext } = deps.handoff;

	// How the next agent swap goes: turns it drops, a delay, a refusal, or a new host slow to listen.
	app.post("/__test/chats/:id/swap", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const chat = chatOf(id);
		chat.swap = { ...chat.swap, ...(request.body as Partial<FakeChat["swap"]>) };
		return reply.status(204).send();
	});

	// Replace the slash command list and send it to every attachment, as the host does.
	app.post("/__test/chats/:id/commands", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const chat = chatOf(id);
		chat.commands = (request.body as { commands: ChatCommand[] }).commands;
		emit(id, chat.sockets, {
			type: "commands",
			commands: side.commandsFor(id, chat.commands),
		});
		return reply.status(204).send();
	});

	// A main turn that stays open until a test finishes it (body: action
	// "start" or "finish"), so a side question can be asked while it runs.
	app.post("/__test/chats/:id/main-turn", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const chat = chatOf(id);
		const { action } = request.body as { action: "start" | "finish" };
		if (action === "start") {
			chat.started = true;
			record(id, chat.sockets, { type: "turn.started", at: Date.now() });
			record(id, chat.sockets, {
				type: "message",
				id: `m-user-${chat.seq}`,
				role: "user",
				markdown: "Main question",
			});
		} else {
			record(id, chat.sockets, {
				type: "message",
				id: `m-reply-${chat.seq}`,
				role: "assistant",
				markdown: "Main answer",
			});
			record(id, chat.sockets, {
				type: "turn.finished",
				at: Date.now(),
				status: "done",
			});
		}
		return reply.status(204).send();
	});

	// Replace the MCP server list and send it to every attachment, as the host does.
	app.post("/__test/chats/:id/mcp", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const chat = chatOf(id);
		chat.mcp = (request.body as { servers: ChatMcpServer[] }).servers;
		emit(id, chat.sockets, { type: "mcp", servers: chat.mcp });
		return reply.status(204).send();
	});

	// Set what the host says of the student's sign-in (body: state, and
	// afterCheck for what a Check again finds) and send it to every
	// attachment, as the host does after it asks the agent.
	app.post("/__test/chats/:id/sign-in", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const chat = chatOf(id);
		const body = request.body as { state: ChatSignIn; afterCheck?: ChatSignIn };
		chat.signIn = body.state;
		chat.signInAfterCheck = body.afterCheck ?? null;
		emit(id, chat.sockets, { type: "signIn", state: chat.signIn });
		return reply.status(204).send();
	});

	// Replace the model list and send it to every attachment, as the host does.
	app.post("/__test/chats/:id/models", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const chat = chatOf(id);
		chat.models = (request.body as { models: ChatModelInfo[] }).models;
		emit(id, chat.sockets, { type: "models", models: chat.models });
		return reply.status(204).send();
	});

	// Set the context figures (body: usedTokens, windowTokens, cache, and
	// optionally the growth counts) and send them to every attachment, as the
	// host does after a request; later attachments get them too.
	app.post("/__test/chats/:id/context", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		setContext(id, request.body as Record<string, unknown>);
		return reply.status(204).send();
	});

	// Write an automatic handoff note and post its notice, as the host does
	// when the student has been away until shortly before the cache goes cold.
	// The host writes one only while nothing runs, so an open card refuses it.
	app.post("/__test/chats/:id/auto-handoff", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		if (chatOf(id).openCards.length > 0) return reply.status(409).send();
		autoHandoff(id);
		return reply.status(204).send();
	});

	// Change the newest automatic note's file, as an agent might.
	app.post("/__test/chats/:id/auto-handoff/note", async (request, reply) => {
		const body = request.body as { markdown: string };
		editNote((request.params as { id: string }).id, body.markdown);
		return reply.status(204).send();
	});

	// Make the chat's next settings change fail at its effort step (body: message).
	app.post("/__test/chats/:id/settings-fail", async (request, reply) => {
		const chat = chatOf((request.params as { id: string }).id);
		chat.settingsFailure = (request.body as { message: string }).message;
		return reply.status(204).send();
	});

	// Make the chat's next fresh start fail.
	app.post("/__test/chats/:id/handoff-fail", async (request, reply) => {
		failNext((request.params as { id: string }).id);
		return reply.status(204).send();
	});

	// Every raw frame the fake received, so a test can compare bytes.
	app.get("/__test/chats/:id/received", async (request) => {
		const id = (request.params as { id: string }).id;
		return { received: chats.get(id)?.received ?? [] };
	});

	// Close every attachment from the agent's side with a code and reason.
	app.post("/__test/chats/:id/close", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const body = request.body as { code: number; reason: string };
		for (const peer of chats.get(id)?.sockets ?? []) peer.close(body.code, body.reason);
		return reply.status(204).send();
	});

	// One raw text frame of the given size, for the relay's frame cap.
	app.post("/__test/chats/:id/raw", async (request, reply) => {
		const id = (request.params as { id: string }).id;
		const body = request.body as { bytes: number };
		const frame = "x".repeat(body.bytes);
		for (const peer of chats.get(id)?.sockets ?? []) peer.send(frame);
		return reply.status(204).send();
	});

	// The answers the browsers sent, so a Playwright test can read them back.
	app.get("/__test/chats/:id/answers", async (request) => {
		const id = (request.params as { id: string }).id;
		return { answers: chats.get(id)?.answers ?? [] };
	});
}
