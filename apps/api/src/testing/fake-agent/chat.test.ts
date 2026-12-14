import { CHAT_START_SETTINGS, ChatServerEvent } from "@portikus/contracts";
import { beforeAll, describe, expect, test } from "vitest";
import type WebSocket from "ws";
import { types, untilAttached, useFakeChatAgent } from "./chat-test-client.js";

/** Every frame the fake chat sends must be one the contract accepts (SPEC.md §9.7). */

const ID = "550e8400-e29b-41d4-a716-446655440000";
const agent = useFakeChatAgent();
const { newChat } = agent;
const connect = (id = ID) => agent.connect(id);

beforeAll(async () => {
	await newChat(ID);
});

const send = (ws: WebSocket, text: string) =>
	ws.send(JSON.stringify({ type: "send", text, attachments: [] }));

test("an attach replays the earlier turn, then the latest state in the host's order, and starts nothing", async () => {
	const first = await connect();
	await untilAttached(first);
	first.ws.close();
	expect(types(first.frames)).toEqual([
		"snapshot",
		"turn.started",
		"message",
		"message",
		"turn.finished",
		"models",
		"modes",
		"settings",
		"rules",
		"commands",
		"mcp",
	]);
	const frames = first.frames.map((one) => JSON.parse(one));
	expect(frames[0]).not.toHaveProperty("messages");
	expect(frames[0].turnRunning).toBe(false);
	expect(frames.find((one) => one.type === "rules").rules).toEqual([]);
	expect(frames[1].at).toBeLessThan(frames[4].at);
	expect(frames[4].status).toBe("done");
});

test("an attach sends history, decisions, the side conversation, then the state in the order the host core sends it", async () => {
	const id = "550e8400-e29b-41d4-a716-4466554400a1";
	await newChat(id);
	const post = (path: string, body: object) =>
		fetch(`http://127.0.0.1:${agent.port}/__test/chats/${id}/${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const first = await connect(id);
	await untilAttached(first);
	send(first.ws, "start");
	await expect.poll(() => types(first.frames).at(-1)).toBe("turn.finished");
	first.ws.send(
		JSON.stringify({
			type: "permission.answer",
			id: "card-permission",
			optionId: "allow",
		}),
	);
	await expect.poll(() => types(first.frames)).toContain("card.resolved");
	await post("side", { offered: true, delayMs: 0 });
	first.ws.send(JSON.stringify({ type: "side.ask", text: "why?" }));
	await expect
		.poll(() => types(first.frames).filter((one) => one === "side").length)
		.toBe(5);
	await post("sign-in", { state: "signedIn" });
	await post("context", { usedTokens: 1000, windowTokens: 200000, cache: null });
	await post("main-turn", { action: "start" });

	const late = await connect(id);
	await expect.poll(() => types(late.frames)).toContain("context");
	const order = types(late.frames);
	const sides = order.filter((one) => one === "side").length;
	expect(order.slice(order.indexOf("card.resolved"))).toEqual([
		"card.resolved",
		...Array<string>(sides).fill("side"),
		"models",
		"modes",
		"settings",
		"rules",
		"commands",
		"mcp",
		"signIn",
		"context",
	]);
	expect(sides).toBeGreaterThan(0);
	// The main turn started and has not finished.
	expect(JSON.parse(late.frames[0] ?? "")).toMatchObject({
		type: "snapshot",
		turnRunning: true,
	});
	// Every numbered frame follows the snapshot with no gap.
	const seqs = late.frames
		.map((one) => JSON.parse(one))
		.filter((one) => one.type !== "side")
		.map((one) => one.seq as number);
	expect(seqs).toEqual(seqs.map((_, i) => (seqs[0] ?? 0) + i));
	late.ws.close();

	await post("main-turn", { action: "finish" });
	const after = await connect(id);
	await expect.poll(() => types(after.frames)).toContain("context");
	expect(JSON.parse(after.frames[0] ?? "").turnRunning).toBe(false);
	after.ws.close();
	first.ws.send(JSON.stringify({ type: "side.end" }));
	first.ws.close();
});

test("the command list is sent on attach and a test can replace it for every attachment", async () => {
	const first = await connect();
	await expect.poll(() => types(first.frames).includes("commands")).toBe(true);
	const listed = first.frames
		.map((one) => JSON.parse(one))
		.find((e) => e.type === "commands");
	expect(listed.commands.some((c: { terminalOnly: boolean }) => c.terminalOnly)).toBe(
		true,
	);

	const replaced = [{ name: "deploy", description: "Ship it", terminalOnly: false }];
	const response = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${ID}/commands`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ commands: replaced }),
		},
	);
	expect(response.status).toBe(204);
	await expect
		.poll(() => types(first.frames).filter((one) => one === "commands").length)
		.toBe(2);
	expect(JSON.parse(first.frames.at(-1) ?? "").commands).toEqual(replaced);
	const late = await connect();
	await expect.poll(() => types(late.frames).includes("commands")).toBe(true);
	expect(
		JSON.parse(late.frames.find((f) => JSON.parse(f).type === "commands") ?? "")
			.commands,
	).toEqual(replaced);
	late.ws.close();
	first.ws.close();
	// Put the default back for the tests after this one.
	await fetch(`http://127.0.0.1:${agent.port}/__test/chats/${ID}/commands`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ commands: listed.commands }),
	});
});

test("the first send runs the scripted turn; later attachments replay it", async () => {
	const first = await connect();
	const second = await connect();
	await untilAttached(second);
	send(first.ws, "start");
	await expect
		.poll(() => types(first.frames).includes("permission.requested"))
		.toBe(true);
	await expect.poll(() => types(first.frames).at(-1)).toBe("turn.finished");

	const late = await connect();
	await untilAttached(late);
	const lateTypes = types(late.frames);
	expect(lateTypes).toContain("tool.started");
	expect(lateTypes).not.toContain("permission.requested");
	expect(lateTypes.at(-1)).toBe("mcp");
	const snapshot = JSON.parse(late.frames[0] ?? "");
	expect(snapshot.cards.map((card: { id: string }) => card.id)).toEqual([
		"card-question",
		"card-permission",
	]);
	late.ws.close();
	second.ws.close();
	first.ws.close();
});

test("an answer, a send, set and interrupt all validate", async () => {
	const first = await connect();
	const second = await connect();
	await untilAttached(second);
	first.ws.send(
		JSON.stringify({
			type: "question.answer",
			id: "card-question",
			answers: { a: "b" },
		}),
	);
	await expect
		.poll(() => types(second.frames).filter((one) => one === "card.resolved").length)
		.toBe(1);
	// A second answer to the same card is ignored.
	second.ws.send(
		JSON.stringify({
			type: "question.answer",
			id: "card-question",
			answers: { a: "c" },
		}),
	);
	const before = types(first.frames).filter((one) => one === "turn.finished").length;
	send(first.ws, "hello");
	first.ws.send(JSON.stringify({ type: "set", effort: "high" }));
	first.ws.send(JSON.stringify({ type: "interrupt" }));
	await expect
		.poll(() => types(first.frames).filter((one) => one === "turn.finished").length)
		.toBe(before + 2);
	await expect
		.poll(() => types(first.frames).filter((one) => one === "settings").length)
		.toBe(2);

	for (const frame of [...first.frames, ...second.frames]) {
		expect(ChatServerEvent.safeParse(JSON.parse(frame)).success, frame).toBe(true);
	}
	expect(types(first.frames).filter((one) => one === "card.resolved")).toHaveLength(1);

	const reply = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${ID}/answers`,
	);
	expect(((await reply.json()) as { answers: unknown[] }).answers).toEqual([
		{ type: "question.answer", id: "card-question", answers: { a: "b" } },
	]);
	first.ws.close();
	second.ws.close();
});

test("a test can set the context figures; every attachment and later ones get them", async () => {
	const first = await connect();
	await untilAttached(first);
	expect(types(first.frames)).not.toContain("context");
	const figures = {
		usedTokens: 144000,
		windowTokens: 200000,
		cache: { at: Date.now(), ttlSeconds: 300 },
	};
	const response = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${ID}/context`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(figures),
		},
	);
	expect(response.status).toBe(204);
	await expect.poll(() => types(first.frames).includes("context")).toBe(true);
	expect(JSON.parse(first.frames.at(-1) ?? "")).toMatchObject(figures);
	const late = await connect();
	await expect.poll(() => types(late.frames)).toContain("context");
	expect(
		JSON.parse(late.frames.find((f) => JSON.parse(f).type === "context") ?? ""),
	).toMatchObject(figures);
	late.ws.close();
	first.ws.close();
});

test("the model list is sent before the settings, and a test can replace it for every attachment", async () => {
	const first = await connect();
	await untilAttached(first);
	const listed = first.frames
		.map((one) => JSON.parse(one))
		.find((e) => e.type === "models");
	expect(
		listed.models.some((m: { value: string }) => m.value === "claude-opus-4-8"),
	).toBe(true);
	const replaced = [
		{
			value: "default",
			displayName: "Default",
			description: "Whatever Claude Code picks",
			supportsAutoMode: false,
		},
	];
	const response = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${ID}/models`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ models: replaced }),
		},
	);
	expect(response.status).toBe(204);
	await expect
		.poll(() => types(first.frames).filter((one) => one === "models").length)
		.toBe(2);
	expect(JSON.parse(first.frames.at(-1) ?? "").models).toEqual(replaced);
	first.ws.close();
	// Put the list back for the tests after this one.
	await fetch(`http://127.0.0.1:${agent.port}/__test/chats/${ID}/models`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ models: listed.models }),
	});
});

for (const [optionId, decision] of [
	["allow", "allowed"],
	["always", "allowedAlways"],
	["deny", "denied"],
] as const) {
	test(`answering a permission card with ${optionId} sends ${decision}, and a later attachment gets it after the history`, async () => {
		const chatId = `550e8400-e29b-41d4-a716-44665544${optionId === "allow" ? "0001" : optionId === "always" ? "0002" : "0003"}`;
		await newChat(chatId);
		const first = await connect(chatId);
		const second = await connect(chatId);
		await untilAttached(second);
		send(first.ws, "start");
		await expect.poll(() => types(first.frames).at(-1)).toBe("turn.finished");
		first.ws.send(
			JSON.stringify({ type: "permission.answer", id: "card-permission", optionId }),
		);
		await expect
			.poll(() => types(second.frames).filter((one) => one === "card.resolved").length)
			.toBe(1);
		const resolved = second.frames
			.map((one) => JSON.parse(one))
			.find((one) => one.type === "card.resolved");
		expect(resolved).toMatchObject({ id: "card-permission", decision });

		const late = await connect(chatId);
		await untilAttached(late);
		const lateTypes = types(late.frames);
		expect(lateTypes.filter((one) => one === "card.resolved")).toHaveLength(1);
		expect(lateTypes.indexOf("card.resolved")).toBeGreaterThan(
			lateTypes.lastIndexOf("tool.started"),
		);
		for (const frame of late.frames) {
			expect(ChatServerEvent.safeParse(JSON.parse(frame)).success, frame).toBe(true);
		}
		expect(
			JSON.parse(late.frames.find((one) => one.includes('"card.resolved"')) ?? ""),
		).toMatchObject({ id: "card-permission", decision });
		for (const one of [first, second, late]) one.ws.close();
	});
}

test("a question answer carries no decision, and /clear forgets them", async () => {
	const chatId = "550e8400-e29b-41d4-a716-446655440004";
	await newChat(chatId);
	const first = await connect(chatId);
	await untilAttached(first);
	send(first.ws, "start");
	await expect.poll(() => types(first.frames).at(-1)).toBe("turn.finished");
	first.ws.send(
		JSON.stringify({
			type: "question.answer",
			id: "card-question",
			answers: { a: "b" },
		}),
	);
	first.ws.send(
		JSON.stringify({
			type: "permission.answer",
			id: "card-permission",
			optionId: "allow",
		}),
	);
	await expect
		.poll(() => types(first.frames).filter((one) => one === "card.resolved").length)
		.toBe(2);
	const resolved = first.frames
		.map((one) => JSON.parse(one))
		.filter((one) => one.type === "card.resolved");
	expect(resolved[0]).not.toHaveProperty("decision");
	expect(resolved[1]).toMatchObject({ decision: "allowed" });

	send(first.ws, "/clear");
	await expect
		.poll(() => types(first.frames).filter((one) => one === "snapshot").length)
		.toBe(2);
	const late = await connect(chatId);
	await untilAttached(late);
	expect(types(late.frames)).not.toContain("card.resolved");
	first.ws.close();
	late.ws.close();
});

test("the permission card offers Allow once, Always allow and Deny, and an unknown option leaves it open", async () => {
	const chatId = "550e8400-e29b-41d4-a716-446655440005";
	await newChat(chatId);
	const first = await connect(chatId);
	await untilAttached(first);
	send(first.ws, "start");
	await expect.poll(() => types(first.frames).at(-1)).toBe("turn.finished");
	const permission = first.frames
		.map((one) => JSON.parse(one))
		.find((one) => one.type === "permission.requested");
	expect(permission.options.map((option: { id: string }) => option.id)).toEqual([
		"allow",
		"always",
		"deny",
	]);

	first.ws.send(
		JSON.stringify({
			type: "permission.answer",
			id: "card-permission",
			optionId: "bogus",
		}),
	);
	first.ws.send(
		JSON.stringify({
			type: "permission.answer",
			id: "card-permission",
			optionId: "deny",
		}),
	);
	await expect
		.poll(() => types(first.frames).filter((one) => one === "card.resolved").length)
		.toBe(1);
	const reply = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${chatId}/answers`,
	);
	expect(((await reply.json()) as { answers: unknown[] }).answers).toEqual([
		{ type: "permission.answer", id: "card-permission", optionId: "deny" },
	]);
	first.ws.close();
});

type Event = ChatServerEvent;
type Of<T extends Event["type"]> = Extract<Event, { type: T }>;

/** Every frame of a list, read through the contract. */
const parsed = (frames: string[]): Event[] =>
	frames.map((one) => ChatServerEvent.parse(JSON.parse(one)));

/** The first event of a type; a test that needs one fails when it is missing. */
function first_<T extends Event["type"]>(events: Event[], type: T): Of<T> {
	const found = events.find((one): one is Of<T> => one.type === type);
	if (!found) throw new Error(`no ${type} event`);
	return found;
}

function all_<T extends Event["type"]>(events: Event[], type: T): Of<T>[] {
	return events.filter((one): one is Of<T> => one.type === type);
}

/** A chat of its own for one agent, attached and waiting for its settings. */
async function attached(id: string, codingAgent: "claude" | "codex") {
	await newChat(id, codingAgent);
	const chat = await connect(id);
	await untilAttached(chat);
	return chat;
}

const decisions = (options: { decision?: string }[]) =>
	options.map((option) => option.decision);

const CLAUDE_CHAT = "550e8400-e29b-41d4-a716-446655440010";
const CODEX_CHAT = "550e8400-e29b-41d4-a716-446655440011";

test("a Claude chat sends its five modes, its skills, and its MCP servers before the settings", async () => {
	const chat = await attached(CLAUDE_CHAT, "claude");
	const events = parsed(chat.frames);
	const { modes } = first_(events, "modes");
	expect(modes.map((mode) => mode.id)).toEqual([
		"default",
		"acceptEdits",
		"plan",
		"auto",
		"bypassPermissions",
	]);
	expect(modes.map((mode) => mode.label)).toEqual([
		"Ask",
		"Accept edits",
		"Plan",
		"Auto",
		"Bypass permissions",
	]);
	expect(modes.filter((mode) => mode.warning).map((mode) => mode.id)).toEqual([
		"bypassPermissions",
	]);
	expect(modes.filter((mode) => mode.plan).map((mode) => mode.id)).toEqual(["plan"]);

	const { commands } = first_(events, "commands");
	expect(commands.find((one) => one.name === "pdf")).toMatchObject({
		prefix: "/",
		terminalOnly: false,
	});
	expect(commands.find((one) => one.name === "mcp")).toMatchObject({
		terminalOnly: false,
	});
	const { servers } = first_(events, "mcp");
	expect(servers.length).toBeGreaterThan(1);
	expect(servers[0]).toMatchObject({ status: "connected" });

	const order = types(chat.frames);
	expect(order.indexOf("commands")).toBeLessThan(order.indexOf("mcp"));
	expect(order.indexOf("modes")).toBeLessThan(order.indexOf("settings"));
	expect(first_(events, "settings")).toEqual(
		expect.objectContaining({ agent: "claude", ...CHAT_START_SETTINGS }),
	);
	chat.ws.close();
});

test("a Claude chat shows a skill row and an MCP tool row with its card on 'demo mcp' only", async () => {
	const id = "550e8400-e29b-41d4-a716-446655440012";
	const chat = await attached(id, "claude");
	send(chat.ws, "start");
	await expect.poll(() => types(chat.frames).at(-1)).toBe("turn.finished");
	const earlier = all_(parsed(chat.frames), "tool.started");
	expect(earlier.map((one) => one.name)).toEqual(["Read", "AskUserQuestion", "Bash"]);

	const before = chat.frames.length;
	send(chat.ws, "demo mcp");
	await expect
		.poll(() => types(chat.frames).filter((one) => one === "turn.finished").length)
		.toBe(3);
	const demo = parsed(chat.frames.slice(before));
	const rows = all_(demo, "tool.started");
	expect(rows.map((one) => one.name)).toEqual(["Skill", "mcp__github__search_issues"]);
	expect(rows[0]?.input).toEqual({ skill: "pdf" });
	const card = first_(demo, "permission.requested");
	expect(card).toMatchObject({
		toolName: "mcp__github__search_issues",
		id: rows[1]?.id,
	});
	expect(decisions(card.options)).toEqual(["allowed", "allowedAlways", "denied"]);
	expect(first_(demo, "error").message).toMatch(/terminal/i);

	chat.ws.send(
		JSON.stringify({ type: "permission.answer", id: card.id, optionId: "always" }),
	);
	await expect
		.poll(() => types(chat.frames).filter((one) => one === "card.resolved").length)
		.toBe(1);
	expect(first_(parsed(chat.frames), "card.resolved")).toMatchObject({
		id: card.id,
		decision: "allowedAlways",
	});
	chat.ws.close();
});

test("every button on the default Claude cards carries its decision", async () => {
	const id = "550e8400-e29b-41d4-a716-446655440013";
	const chat = await attached(id, "claude");
	send(chat.ws, "start");
	await expect.poll(() => types(chat.frames).at(-1)).toBe("turn.finished");
	const card = first_(parsed(chat.frames), "permission.requested");
	expect(card.options.map((option) => [option.id, option.decision])).toEqual([
		["allow", "allowed"],
		["always", "allowedAlways"],
		["deny", "denied"],
	]);
	chat.ws.close();
});

test("a Codex chat lists models with efforts, its five modes, and its skills with a $ prefix", async () => {
	const chat = await attached(CODEX_CHAT, "codex");
	const events = parsed(chat.frames);
	expect(first_(events, "settings")).toMatchObject({
		agent: "codex",
		model: "gpt-5.5",
		effort: "medium",
		mode: "onRequest",
	});

	const { models } = first_(events, "models");
	for (const model of models) {
		expect(model.efforts).toContain(model.defaultEffort);
	}
	expect(models.some((model) => model.efforts?.includes("ultra"))).toBe(true);
	expect(models.some((model) => model.value === "gpt-5.5")).toBe(true);

	const { modes } = first_(events, "modes");
	expect(modes.map((mode) => mode.id)).toEqual([
		"untrusted",
		"readOnly",
		"plan",
		"onRequest",
		"fullAccess",
	]);
	expect(modes.map((mode) => mode.label)).toEqual([
		"Ask",
		"Read only",
		"Plan",
		"Auto",
		"Full access",
	]);
	expect(modes.filter((mode) => mode.warning).map((mode) => mode.id)).toEqual([
		"fullAccess",
	]);
	expect(modes.filter((mode) => mode.plan).map((mode) => mode.id)).toEqual(["plan"]);

	const { commands } = first_(events, "commands");
	expect(commands.filter((one) => one.prefix === "$").length).toBeGreaterThan(0);
	for (const name of ["model", "effort", "permissions", "plan", "mcp", "review"]) {
		expect(commands.find((one) => one.name === name)).toMatchObject({
			terminalOnly: false,
		});
	}
	for (const name of [
		"resume",
		"fork",
		"status",
		"diff",
		"init",
		"plugins",
		"logout",
	]) {
		expect(commands.find((one) => one.name === name)).toMatchObject({
			terminalOnly: true,
		});
	}
	expect(first_(events, "mcp").servers.length).toBeGreaterThan(0);
	chat.ws.close();
});

test("a Codex chat's first turn uses the Codex tool shapes and opens every kind of card", async () => {
	const id = "550e8400-e29b-41d4-a716-446655440014";
	const chat = await attached(id, "codex");
	send(chat.ws, "start");
	await expect.poll(() => types(chat.frames).at(-1)).toBe("turn.finished");
	const events = parsed(chat.frames);
	const rows = all_(events, "tool.started");
	const named = (name: string) => rows.filter((one) => one.name === name);
	expect([...new Set(rows.map((one) => one.name))]).toEqual([
		"commandExecution",
		"fileChange",
		"webSearch",
		"imageView",
		"collabAgentToolCall",
		"planSteps",
		"mcpToolCall",
		"plan",
	]);
	const kinds = named("commandExecution").flatMap(
		(one) => (one.input as { actions: { type: string }[] }).actions,
	);
	expect(kinds.map((action) => action.type)).toEqual(["read", "search"]);
	expect(named("fileChange")[0]?.input).toMatchObject({
		changes: [
			{ path: "src/answer.ts", kind: "update", diff: expect.stringContaining("@@") },
		],
	});
	expect(named("mcpToolCall")[0]?.input).toEqual({
		server: "github",
		tool: "search_issues",
		arguments: expect.any(Object),
	});
	expect(named("collabAgentToolCall")[0]?.input).toMatchObject({
		tool: "spawnAgent",
		receivers: [expect.any(String)],
	});
	expect(named("planSteps")[0]?.input).toMatchObject({
		steps: [{ step: expect.any(String), status: "completed" }, {}, {}],
	});

	const permissions = all_(events, "permission.requested");
	const mcp = permissions.find((one) => one.toolName === "mcpToolCall");
	const plan = permissions.find((one) => one.plan !== undefined);
	const question = first_(events, "question.requested");
	if (!mcp || !plan) throw new Error("missing card");
	expect(mcp.id).toBe(named("mcpToolCall")[0]?.id);
	expect(decisions(mcp.options)).toEqual(["allowed", "allowedAlways", "denied"]);
	expect(plan.plan?.length).toBeGreaterThan(0);
	// As the real host: the plan card's decision lands on its own row.
	expect(named("plan")[0]).toMatchObject({ id: plan.id, input: { plan: plan.plan } });
	expect(plan.options.map((option) => option.id)).toEqual([
		"implement-auto",
		"implement-ask",
		"keep-planning",
	]);
	expect(decisions(plan.options)).toEqual(["allowed", "allowed", "denied"]);
	const [freeText, secret] = question.questions;
	if (!freeText || !secret) throw new Error("missing question");
	expect(freeText.options).toEqual([]);
	expect(secret).toMatchObject({ options: [], secret: true });
	expect(first_(events, "error").message).toMatch(/terminal/i);

	// A later attachment sees all three cards open.
	const late = await connect(id);
	await untilAttached(late);
	expect(first_(parsed(late.frames), "snapshot").cards.map((card) => card.id)).toEqual(
		expect.arrayContaining([mcp.id, plan.id, question.id]),
	);

	// Allow for this chat is the session decision, and an answered question
	// leaves no tool output behind because it had no row.
	chat.ws.send(
		JSON.stringify({ type: "permission.answer", id: mcp.id, optionId: "session" }),
	);
	chat.ws.send(
		JSON.stringify({
			type: "question.answer",
			id: question.id,
			answers: { [freeText.question]: "main", [secret.question]: "s3cret" },
		}),
	);
	await expect
		.poll(() => types(chat.frames).filter((one) => one === "card.resolved").length)
		.toBe(2);
	const resolved = all_(parsed(chat.frames), "card.resolved");
	expect(resolved[0]).toMatchObject({ id: mcp.id, decision: "allowedAlways" });
	expect(resolved[1]).not.toHaveProperty("decision");
	expect(
		all_(parsed(chat.frames), "tool.output").filter((one) => one.id === question.id),
	).toEqual([]);

	// The plan's answer finishes its row and lands its decision there.
	chat.ws.send(
		JSON.stringify({
			type: "permission.answer",
			id: plan.id,
			optionId: "implement-ask",
		}),
	);
	await expect
		.poll(() =>
			all_(parsed(chat.frames), "tool.finished").some((one) => one.id === plan.id),
		)
		.toBe(true);
	expect(all_(parsed(chat.frames), "card.resolved").at(-1)).toMatchObject({
		id: plan.id,
		decision: "allowed",
	});
	late.ws.close();
	chat.ws.close();
});

test("a Codex chat's second send is a canned reply, and a settings change keeps the agent", async () => {
	const id = "550e8400-e29b-41d4-a716-446655440015";
	const chat = await attached(id, "codex");
	send(chat.ws, "one");
	await expect.poll(() => types(chat.frames).at(-1)).toBe("turn.finished");
	const before = chat.frames.length;
	send(chat.ws, "two");
	chat.ws.send(JSON.stringify({ type: "set", effort: "ultra", mode: "plan" }));
	await expect
		.poll(() => types(chat.frames).filter((one) => one === "settings").length)
		.toBe(2);
	const later = parsed(chat.frames.slice(before));
	expect(first_(later, "settings")).toMatchObject({
		agent: "codex",
		effort: "ultra",
		mode: "plan",
	});
	expect(all_(later, "tool.started")).toEqual([]);
	chat.ws.close();
});

test("a test can replace the MCP list for every attachment", async () => {
	const id = "550e8400-e29b-41d4-a716-446655440016";
	const chat = await attached(id, "codex");
	const servers = [{ name: "docs", status: "needsAuth" }];
	const response = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${id}/mcp`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ servers }),
		},
	);
	expect(response.status).toBe(204);
	await expect
		.poll(() => types(chat.frames).filter((one) => one === "mcp").length)
		.toBe(2);
	expect(JSON.parse(chat.frames.at(-1) ?? "").servers).toEqual(servers);
	const late = await connect(id);
	await untilAttached(late);
	expect(first_(parsed(late.frames), "mcp").servers).toEqual(servers);
	late.ws.close();
	chat.ws.close();
});

test("a test sets the sign-in state; attaches carry it and Check again finds what the test set", async () => {
	const id = "550e8400-e29b-41d4-a716-4466554400f1";
	await newChat(id, "codex");
	const before = await connect(id);
	await untilAttached(before);
	expect(types(before.frames)).not.toContain("signIn");
	const response = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${id}/sign-in`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ state: "signedOut", afterCheck: "signedIn" }),
		},
	);
	expect(response.status).toBe(204);
	await expect.poll(() => types(before.frames).includes("signIn")).toBe(true);
	before.ws.close();
	const late = await connect(id);
	await expect.poll(() => types(late.frames)).toContain("signIn");
	const states = () =>
		late.frames
			.map((one) => JSON.parse(one))
			.filter((e) => e.type === "signIn")
			.map((e) => e.state);
	expect(states()).toEqual(["signedOut"]);
	late.ws.send(JSON.stringify({ type: "signIn.check" }));
	await expect.poll(states).toEqual(["signedOut", "signedIn"]);
	late.ws.close();
});

describe("growth counts, as the host's chat core keeps them (SPEC.md section 10.8)", () => {
	const post = (id: string, body: object) =>
		fetch(`http://127.0.0.1:${agent.port}/__test/chats/${id}/context`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const contexts = (frames: string[]) =>
		frames.map((one) => JSON.parse(one)).filter((one) => one.type === "context");
	const growthOf = (frames: string[]) => contexts(frames).at(-1)?.growth;
	const figures = (usedTokens: number) => ({
		usedTokens,
		windowTokens: 200000,
		cache: null,
	});
	const none = {
		startTokens: 0,
		messages: 0,
		requests: 0,
		firstMessageTokens: 0,
		firstMessageRequests: 0,
		doneMessages: 0,
		doneTokens: 0,
		doneRequests: 0,
	};

	test("messages and requests rise, a turn's end keeps the warm-up and the finished counts, and a later attach gets them", async () => {
		const id = "550e8400-e29b-41d4-a716-4466554400c1";
		await newChat(id);
		const client = await connect(id);
		await untilAttached(client);
		await post(id, figures(0));
		await post(id, figures(300));
		await expect
			.poll(() => growthOf(client.frames))
			.toEqual({ ...none, startTokens: 300, requests: 1 });
		send(client.ws, "hi");
		// The host re-sends its figures once the finished turn is counted.
		await expect.poll(() => contexts(client.frames)).toHaveLength(3);
		expect(growthOf(client.frames)).toEqual({
			...none,
			startTokens: 300,
			messages: 1,
			requests: 1,
			firstMessageTokens: 300,
			firstMessageRequests: 1,
			doneMessages: 1,
			doneTokens: 300,
			doneRequests: 1,
		});
		await post(id, figures(900));
		send(client.ws, "more");
		await expect.poll(() => contexts(client.frames)).toHaveLength(5);
		const done = {
			startTokens: 300,
			messages: 2,
			requests: 2,
			firstMessageTokens: 300,
			firstMessageRequests: 1,
			doneMessages: 2,
			doneTokens: 900,
			doneRequests: 2,
		};
		expect(growthOf(client.frames)).toEqual(done);
		const late = await connect(id);
		await expect.poll(() => types(late.frames)).toContain("context");
		expect(growthOf(late.frames)).toEqual(done);
		late.ws.close();
		client.ws.close();
	});

	test("/clear starts the counts again, and a drop of more than half restarts them from the figure after it", async () => {
		const id = "550e8400-e29b-41d4-a716-4466554400c2";
		await newChat(id);
		const client = await connect(id);
		await untilAttached(client);
		await post(id, figures(300));
		await post(id, figures(1000));
		await post(id, figures(600));
		await expect
			.poll(() => growthOf(client.frames))
			.toMatchObject({ startTokens: 300, requests: 3 });
		await post(id, figures(250));
		await expect
			.poll(() => growthOf(client.frames))
			.toEqual({ ...none, startTokens: 250 });
		send(client.ws, "/clear");
		await expect.poll(() => types(client.frames).at(-1)).toBe("settings");
		await post(id, figures(400));
		await expect
			.poll(() => growthOf(client.frames))
			.toEqual({ ...none, startTokens: 400, requests: 1 });
		client.ws.close();
	});

	test("counts a test sends replace the fake's own, and later figures count on from them", async () => {
		const id = "550e8400-e29b-41d4-a716-4466554400c3";
		await newChat(id);
		const client = await connect(id);
		await untilAttached(client);
		await post(id, {
			...figures(70000),
			growth: { startTokens: 30000, messages: 2, requests: 4 },
		});
		await expect
			.poll(() => growthOf(client.frames))
			.toEqual({
				...none,
				startTokens: 30000,
				messages: 2,
				requests: 4,
			});
		await post(id, figures(80000));
		await expect.poll(() => growthOf(client.frames)).toMatchObject({ requests: 5 });
		client.ws.close();
	});
});

test("a settings change a test makes fail sends what was taken to every browser and the error to the asker", async () => {
	const id = "550e8400-e29b-41d4-a716-446655440017";
	const asker = await attached(id, "claude");
	const other = await connect(id);
	await untilAttached(other);
	const sent = await fetch(
		`http://127.0.0.1:${agent.port}/__test/chats/${id}/settings-fail`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ message: "settings_not_applied" }),
		},
	);
	expect(sent.status).toBe(204);
	const before = { asker: asker.frames.length, other: other.frames.length };
	asker.ws.send(JSON.stringify({ type: "set", model: "sonnet", effort: "low" }));
	await expect.poll(() => types(asker.frames).at(-1)).toBe("error");
	await expect.poll(() => types(other.frames).at(-1)).toBe("settings");
	const taken = {
		agent: "claude",
		model: "sonnet",
		effort: CHAT_START_SETTINGS.effort,
		mode: CHAT_START_SETTINGS.mode,
	};
	expect(first_(parsed(other.frames.slice(before.other)), "settings")).toMatchObject(
		taken,
	);
	const later = parsed(asker.frames.slice(before.asker));
	expect(first_(later, "settings")).toMatchObject(taken);
	expect(first_(later, "error").message).toBe("settings_not_applied");
	expect(types(other.frames.slice(before.other))).not.toContain("error");
	// Only the next change fails.
	asker.ws.send(JSON.stringify({ type: "set", effort: "low" }));
	await expect
		.poll(() =>
			parsed(asker.frames)
				.filter((one) => one.type === "settings")
				.at(-1),
		)
		.toMatchObject({ effort: "low" });
	asker.ws.close();
	other.ws.close();
});
