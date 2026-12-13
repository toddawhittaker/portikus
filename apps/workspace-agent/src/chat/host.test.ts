import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Options,
	PermissionResult,
	PermissionUpdate,
	Query,
	SDKMessage,
	SDKUserMessage,
	SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
	type ChatServerEvent,
	MAX_ATTACHMENTS_PER_TERMINAL,
	MAX_CHAT_IMAGE_BYTES,
} from "@portikus/contracts";
import { silentLogger } from "@portikus/observability";
import { collectingLogger } from "@portikus/observability/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatEventBody } from "./agent.js";
import type { ClaudeLimitWindows } from "./claude-adapter.js";
import { HANDOFF_COMMAND_INFO } from "./fresh-start.js";
import type { HandoffSegment } from "./handoff.js";
import { ChatHost, type ChatSdk, SETTINGS_CHANGE_TIMEOUT_MS } from "./host.js";
import {
	type ChatSwapState,
	chatSessionsDir,
	readAutoHandoff,
	recordChatSession,
	writeAutoHandoff,
} from "./session-record.js";
import { readLines } from "./wire.js";

const ID = "5d0f4a7e-0a51-4b8e-9d0e-6c3f1b2a9e10";
const OLD = "7a1c2e3f-4b5d-4e6f-8a9b-0c1d2e3f4a5b";

/** A stand-in for one SDK query that the test drives by hand. */
class FakeQuery {
	readonly sent: SDKUserMessage[] = [];
	readonly calls: string[] = [];
	private readonly queue: SDKMessage[] = [];
	private wake: (() => void) | null = null;
	private ended = false;

	constructor(
		readonly options: Options,
		prompt: AsyncIterable<SDKUserMessage>,
	) {
		void (async () => {
			for await (const message of prompt) this.sent.push(message);
		})();
		// The SDK's undeclared side-question method, present only when a test gives it.
		if (sideAnswer) {
			const answer = sideAnswer;
			Object.assign(this, {
				askSideQuestion: (question: string, options: unknown) => {
					this.sideCalls.push({ question, options });
					return answer(question, options);
				},
			});
		}
	}
	readonly sideCalls: { question: string; options: unknown }[] = [];
	/** The SDK's undeclared in-session rename, as Claude Code answers it. */
	readonly liveRenames: { title: string; sessionId: string }[] = [];
	liveRenameFailure: Error | null = null;
	async renameSession(title: string, sessionId: string) {
		this.liveRenames.push({ title, sessionId });
		if (this.liveRenameFailure) throw this.liveRenameFailure;
	}

	emit(message: Partial<SDKMessage> & { type: string }): void {
		this.queue.push(message as SDKMessage);
		this.wake?.();
	}

	ask(
		toolName: string,
		input: Record<string, unknown>,
		toolUseID: string,
		suggestions?: PermissionUpdate[],
	) {
		const controller = new AbortController();
		const result = this.options.canUseTool?.(toolName, input, {
			signal: controller.signal,
			toolUseID,
			requestId: toolUseID,
			...(suggestions ? { suggestions } : {}),
		}) as Promise<PermissionResult>;
		return { result, controller };
	}

	async interrupt() {
		this.calls.push("interrupt");
		return undefined;
	}
	modelFailure: Error | null = null;
	/** When set, each model change waits on it, so a test can overlap two changes. */
	modelGate: Promise<void> | null = null;
	async setModel(model?: string) {
		this.calls.push(`model:${model}`);
		await this.modelGate;
		if (this.modelFailure) throw this.modelFailure;
	}
	modeFailure: Error | null = null;
	/** When set, each mode change waits on it, so a test can hold one open. */
	modeGate: Promise<void> | null = null;
	async setPermissionMode(mode: string) {
		this.calls.push(`mode:${mode}`);
		await this.modeGate;
		if (this.modeFailure) throw this.modeFailure;
	}
	/** The flag layer as the SDK documents it: top-level keys shallow-merge. */
	readonly flags: Record<string, unknown> = {};
	/** When set, each flag change waits on it, so a test can overlap two. */
	flagGate: Promise<void> | null = null;
	flagFailure: Error | null = null;
	async applyFlagSettings(settings: Record<string, unknown>) {
		if ("permissions" in settings) {
			this.calls.push(`permissions:${JSON.stringify(settings.permissions)}`);
		} else {
			this.calls.push(`effort:${settings.effortLevel}`);
		}
		await this.flagGate;
		if (this.flagFailure) throw this.flagFailure;
		Object.assign(this.flags, settings);
	}
	/** What `supportedCommands()` answers; a test may set a failure instead. */
	commandList: { name: string; description: string; argumentHint: string }[] = [];
	commandFailure: Error | null = null;
	async supportedCommands() {
		if (this.commandFailure) throw this.commandFailure;
		return this.commandList;
	}
	/** What the plan-usage request answers; a test may set a failure instead. */
	usage: Record<string, unknown> = { rate_limits_available: false, rate_limits: null };
	usageFailure: Error | null = null;
	usageCalls: unknown[] = [];
	async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(opts: unknown) {
		this.usageCalls.push(opts);
		if (this.usageFailure) throw this.usageFailure;
		return this.usage;
	}
	/** What `getContextUsage()` answers; null makes it fail, as an older SDK would. */
	contextWindow: number | null = startWindow;
	async getContextUsage() {
		if (this.contextWindow === null) throw new Error("unsupported");
		return { maxTokens: this.contextWindow };
	}
	/** What `supportedModels()` answers; null makes it fail. */
	modelRows: Record<string, unknown>[] | null = startModels;
	async supportedModels() {
		if (this.modelRows === null) throw new Error("unsupported");
		return this.modelRows;
	}
	/** What `mcpServerStatus()` answers; null makes it fail. */
	mcpRows: Record<string, unknown>[] | null = [];
	mcpCalls = 0;
	async mcpServerStatus() {
		this.mcpCalls += 1;
		if (this.mcpRows === null) throw new Error("unsupported");
		return this.mcpRows;
	}
	/** A server asks the student for input, as the SDK's callback hears it. */
	elicit(request: Record<string, unknown> = {}) {
		return this.options.onElicitation?.(
			{ serverName: "docs", message: "Your token?", ...request } as never,
			{ signal: new AbortController().signal, requestId: "r1" },
		);
	}
	close() {
		this.ended = true;
		this.wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
		for (;;) {
			const next = this.queue.shift();
			if (next) {
				yield next;
				continue;
			}
			if (this.ended) return;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
			this.wake = null;
		}
	}
}

interface Client {
	socket: Socket;
	events: ChatServerEvent[];
	send: (message: unknown) => void;
	closed: Promise<void>;
}

/** What a query started now answers a side question with; null leaves the method out. */
let sideAnswer: ((question: string, options: unknown) => Promise<unknown>) | null =
	null;

/** What a query started now answers for its window and its models. */
let startWindow: number | null;
let startModels: Record<string, unknown>[] | null;

let dir: string;
let host: ChatHost;
let queries: FakeQuery[];
let posted: ClaudeLimitWindows[];
let exists: boolean;
/** The transcript reads, by session id, and what each returns. */
let reads: string[];
let transcript: () => Promise<SessionMessage[]>;
/** Each session's title in the fake session files, and the titles posted. */
let titles: Map<string, string>;
let subagentTranscripts: Map<string, SessionMessage[]>;
let postedTitles: (string | null)[];

const EARLIER: SessionMessage[] = [
	{
		type: "user",
		uuid: "u1",
		session_id: ID,
		message: { role: "user", content: "earlier question" },
		parent_tool_use_id: null,
		parent_agent_id: null,
		timestamp: "2026-11-07T10:00:00.000Z",
	} as SessionMessage,
];

function sdk(): ChatSdk {
	return {
		query: ((params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
			const fake = new FakeQuery(params.options, params.prompt);
			queries.push(fake);
			return fake as unknown as Query;
		}) as ChatSdk["query"],
		sessionExists: async () => exists,
		sessionMessages: async (id) => {
			reads.push(id);
			return transcript();
		},
		sessionTitle: async (id) => titles.get(id) ?? null,
		renameSession: async (id, title) => {
			titles.set(id, title);
		},
		subagentIds: async () => [...subagentTranscripts.keys()],
		subagentMessages: async (_id, agentId, _dir, limit) =>
			(subagentTranscripts.get(agentId) ?? []).slice(0, limit),
	};
}

async function attach(): Promise<Client> {
	const socket = connect(host.socketPath);
	const events: ChatServerEvent[] = [];
	readLines(socket, 16 * 1024 * 1024, (line) => events.push(JSON.parse(line)));
	// The host destroys every attachment on stop; a reset then is expected.
	socket.on("error", () => undefined);
	await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
	const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
	return {
		socket,
		events,
		closed,
		send: (message) => socket.write(`${JSON.stringify(message)}\n`),
	};
}

function delta(text: string) {
	return {
		type: "stream_event",
		event: {
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text },
		},
	} as never;
}

/** The stand-in SDK a host holds, so a test can slow or count one call. */
function sdkOf(chat: ChatHost): ChatSdk {
	return (chat as unknown as { agent: { sdk: ChatSdk } }).agent.sdk;
}

function ofType<T extends ChatServerEvent["type"]>(client: Client, type: T) {
	return client.events.filter(
		(e): e is Extract<ChatServerEvent, { type: T }> => e.type === type,
	);
}

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "pk-chat-"));
	await mkdir(join(dir, "projects", "demo"), { recursive: true });
	queries = [];
	posted = [];
	sideAnswer = null;
	exists = false;
	reads = [];
	transcript = async () => EARLIER;
	startWindow = null;
	startModels = null;
	titles = new Map();
	subagentTranscripts = new Map();
	postedTitles = [];
	host = makeHost();
	await host.start();
});

function makeHost(claudePath?: string): ChatHost {
	return new ChatHost({
		...(claudePath ? { claudePath } : {}),
		terminalId: ID,
		projectDir: join(dir, "projects", "demo"),
		homeDir: dir,
		socketDir: join(dir, "chat"),
		log: silentLogger(),
		postLimits: async (windows) => {
			posted.push(windows);
		},
		postTitle: async (title) => {
			postedTitles.push(title);
		},
		sdk: sdk(),
	});
}

afterEach(async () => {
	await host.stop();
	await rm(dir, { recursive: true, force: true });
});

describe("starting", () => {
	test("a new chat uses the terminal id as the session id and the shared binary", () => {
		const options = queries[0]?.options;
		expect(options?.sessionId).toBe(ID);
		expect(options?.resume).toBeUndefined();
		expect(options?.pathToClaudeCodeExecutable).toBe(
			"/opt/portikus/coding-agents/bin/claude",
		);
		expect(options?.includePartialMessages).toBe(true);
		// The picker offers bypass, which the SDK refuses without this.
		expect(options?.allowDangerouslySkipPermissions).toBe(true);
	});

	test("a chat with a transcript resumes it", async () => {
		await host.stop();
		exists = true;
		queries = [];
		host = new ChatHost({
			terminalId: ID,
			projectDir: join(dir, "projects", "demo"),
			homeDir: dir,
			socketDir: join(dir, "chat"),
			log: silentLogger(),
			postLimits: async () => undefined,
			postTitle: async () => undefined,
			sdk: sdk(),
		});
		await host.start();
		expect(queries[0]?.options.resume).toBe(ID);
		expect(queries[0]?.options.sessionId).toBeUndefined();
	});

	test("a chat resuming an ended one continues that session and replays it", async () => {
		await host.stop();
		exists = true;
		queries = [];
		host = new ChatHost({
			terminalId: ID,
			sessionId: OLD,
			projectDir: join(dir, "projects", "demo"),
			homeDir: dir,
			socketDir: join(dir, "chat"),
			log: silentLogger(),
			postLimits: async () => undefined,
			postTitle: async () => undefined,
			sdk: sdk(),
		});
		await host.start();
		expect(queries[0]?.options.resume).toBe(OLD);
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		expect(reads).toEqual([OLD]);
		expect(client.events[0]).toMatchObject({ type: "snapshot", sessionId: ID });
		expect(ofType(client, "message")[0]).toMatchObject({
			markdown: "earlier question",
		});
	});

	test("after /clear the tab follows the new session, and the next start resumes it", async () => {
		const NEW = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "rules")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "system",
			subtype: "init",
			session_id: ID,
			model: "m",
			permissionMode: "default",
		} as never);
		fake.emit({
			type: "system",
			subtype: "init",
			session_id: NEW,
			model: "m",
			permissionMode: "default",
		} as never);
		await vi.waitFor(() => expect(ofType(client, "snapshot")).toHaveLength(2));
		const after = client.events.slice(
			client.events.lastIndexOf(ofType(client, "snapshot")[1] as ChatServerEvent),
		);
		expect(after.filter((e) => e.type === "message")).toEqual([]);
		await vi.waitFor(async () =>
			expect(await readFile(join(chatSessionsDir(dir), ID), "utf8")).toBe(NEW),
		);

		// A restarted host reads the record and resumes the new session.
		await host.stop();
		exists = true;
		queries = [];
		reads = [];
		host = new ChatHost({
			terminalId: ID,
			sessionId: await recordChatSession(dir, ID),
			projectDir: join(dir, "projects", "demo"),
			homeDir: dir,
			socketDir: join(dir, "chat"),
			log: silentLogger(),
			postLimits: async () => undefined,
			postTitle: async () => undefined,
			sdk: sdk(),
		});
		await host.start();
		expect(queries[0]?.options.resume).toBe(NEW);
		const again = await attach();
		await vi.waitFor(() => expect(ofType(again, "settings")).toHaveLength(1));
		expect(reads).toEqual([NEW]);
	});

	test("the socket and its directory are the workspace user's alone", async () => {
		expect((await stat(join(dir, "chat"))).mode & 0o777).toBe(0o700);
		expect((await stat(host.socketPath)).mode & 0o777).toBe(0o600);
	});
});

describe("attaching", () => {
	test("the snapshot comes first, then history replayed as events, then the settings", async () => {
		const client = await attach();
		await vi.waitFor(() => expect(client.events.length).toBeGreaterThanOrEqual(7));
		expect(client.events[0]).toEqual({
			type: "snapshot",
			sessionId: ID,
			seq: expect.any(Number),
			cards: [],
			turnRunning: false,
			truncated: false,
		});
		const at = Date.parse("2026-11-07T10:00:00.000Z");
		expect(client.events.slice(1, 4)).toMatchObject([
			{ type: "turn.started", at },
			{ type: "message", id: "u1", role: "user", markdown: "earlier question" },
			{ type: "turn.finished", status: "done", at },
		]);
		const seqs = client.events.map((event) => (event as { seq: number }).seq);
		expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
		expect(client.events[4]).toMatchObject({ type: "modes" });
		expect(client.events[5]).toMatchObject({
			type: "settings",
			agent: "claude",
			model: "opus",
			effort: "medium",
			mode: "auto",
		});
		expect(client.events[6]).toMatchObject({ type: "rules", rules: [] });
	});

	test("events during the transcript read come after the replay, numbered in order, without doubling the partial reply", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "stream_event",
			event: { type: "message_start", message: { id: "msg_1" } },
		} as never);
		fake.emit(delta("Wo"));
		let release: () => void = () => undefined;
		const reading = new Promise<void>((resolve) => {
			release = resolve;
		});
		transcript = async () => {
			await reading;
			return EARLIER;
		};
		const client = await attach();
		await vi.waitFor(() => expect(reads).toHaveLength(1));
		fake.emit(delta("rk"));
		const { result } = fake.ask("Bash", { command: "ls" }, "toolu_during");
		void result;
		// Let the host take both before the read finishes.
		await new Promise((resolve) => setTimeout(resolve, 50));
		release();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		const seqs = client.events.slice(1).map((event) => (event as { seq: number }).seq);
		expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
		expect(new Set(seqs).size).toBe(seqs.length);
		const types = client.events.map((event) => event.type);
		expect(types.indexOf("permission.requested")).toBeGreaterThan(
			types.lastIndexOf("message"),
		);
		expect(ofType(client, "snapshot")[0]?.cards).toEqual([]);
		expect(ofType(client, "permission.requested")).toHaveLength(1);
		const text = ofType(client, "text.delta")
			.map((event) => event.text)
			.join("");
		expect(text).toBe("Work");
	});

	test(`a ${MAX_ATTACHMENTS_PER_TERMINAL + 1}th attachment is refused`, async () => {
		const clients = [];
		for (let i = 0; i < MAX_ATTACHMENTS_PER_TERMINAL; i++) clients.push(await attach());
		const extra = await attach();
		await extra.closed;
		expect(extra.events).toEqual([expect.objectContaining({ type: "error" })]);
		for (const client of clients) expect(client.socket.destroyed).toBe(false);
	});
});

describe("cards", () => {
	test("a question waits, the first answer wins, and both attachments see it resolved", async () => {
		const a = await attach();
		const b = await attach();
		const question = {
			question: "Which colour?",
			header: "Colour",
			multiSelect: false,
			options: [
				{ label: "Red", description: "" },
				{ label: "Blue", description: "" },
			],
		};
		const fake = queries[0] as FakeQuery;
		const { result } = fake.ask(
			"AskUserQuestion",
			{ questions: [question] },
			"toolu_q",
		);
		let settled = false;
		void result.then(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(ofType(b, "question.requested")).toHaveLength(1));
		expect(ofType(a, "question.requested")[0]).toMatchObject({
			id: "toolu_q",
			questions: [question],
		});

		// No time limit: still open after a while, and in a new attachment's snapshot.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(settled).toBe(false);
		const late = await attach();
		await vi.waitFor(() => expect(ofType(late, "snapshot")).toHaveLength(1));
		expect(ofType(late, "snapshot")[0]?.cards).toMatchObject([
			{ type: "question", id: "toolu_q" },
		]);

		b.send({
			type: "question.answer",
			id: "toolu_q",
			answers: { "Which colour?": "Blue" },
			notes: { "Which colour?": "navy" },
		});
		a.send({
			type: "question.answer",
			id: "toolu_q",
			answers: { "Which colour?": "Red" },
		});
		expect(await result).toEqual({
			behavior: "allow",
			updatedInput: {
				questions: [question],
				answers: { "Which colour?": "Blue" },
				annotations: { "Which colour?": { notes: "navy" } },
			},
		});
		for (const client of [a, b, late]) {
			await vi.waitFor(() =>
				expect(ofType(client, "card.resolved")).toEqual([
					expect.objectContaining({ id: "toolu_q" }),
				]),
			);
		}
	});

	for (const [capabilities, expected] of [
		[["ask_user_question_unanswered_v1"], { "Which size?": { unanswered: "skipped" } }],
		[[], undefined],
	] as const) {
		test(`a skipped question is marked only when init allows it (${capabilities.length > 0})`, async () => {
			const a = await attach();
			const fake = queries[0] as FakeQuery;
			fake.emit({
				type: "system",
				subtype: "init",
				model: "claude-haiku-4-5",
				permissionMode: "default",
				capabilities: [...capabilities],
			} as never);
			await vi.waitFor(() =>
				expect(ofType(a, "settings").at(-1)?.mode).toBe("default"),
			);
			const options = [
				{ label: "A", description: "" },
				{ label: "B", description: "" },
			];
			const questions = [
				{ question: "Which colour?", header: "Colour", multiSelect: false, options },
				{ question: "Which size?", header: "Size", multiSelect: false, options },
			];
			const { result } = fake.ask("AskUserQuestion", { questions }, "toolu_s");
			await vi.waitFor(() => expect(ofType(a, "question.requested")).toHaveLength(1));
			a.send({
				type: "question.answer",
				id: "toolu_s",
				answers: { "Which colour?": "A" },
			});
			const answered = (await result) as { updatedInput: Record<string, unknown> };
			expect(answered.updatedInput.annotations).toEqual(expected);
		});
	}

	test("a permission answer with an option the card lacks is ignored", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result } = fake.ask("Bash", { command: "rm -rf build" }, "toolu_p");
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
		a.send({ type: "permission.answer", id: "toolu_p", optionId: "always" });
		a.send({ type: "permission.answer", id: "toolu_p", optionId: "deny" });
		expect((await result).behavior).toBe("deny");
	});

	describe("decisions", () => {
		const SUGGESTION: PermissionUpdate[] = [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "npm test:*" }],
				behavior: "allow",
				destination: "session",
			},
		];
		/** A transcript in which `ids` are tool calls, so a replay shows them. */
		const callsTo = (...ids: string[]): SessionMessage[] => [
			...EARLIER,
			{
				type: "assistant",
				uuid: "a-calls",
				session_id: ID,
				parent_tool_use_id: null,
				parent_agent_id: null,
				message: {
					id: "msg-calls",
					role: "assistant",
					model: "claude-opus-5-5",
					content: ids.map((id) => ({
						type: "tool_use",
						id,
						name: "Bash",
						input: { command: "ls" },
					})),
				},
			} as SessionMessage,
		];
		const resolved = (client: Client) =>
			ofType(client, "card.resolved").map(({ id, decision }) => ({ id, decision }));

		for (const [optionId, decision, toolName] of [
			["allow", "allowed", "Bash"],
			["always", "allowedAlways", "Bash"],
			["deny", "denied", "Bash"],
			["allow-accept-edits", "allowed", "ExitPlanMode"],
			["allow-ask-edits", "allowed", "ExitPlanMode"],
		] as const) {
			test(`answering ${optionId} sends ${decision} with card.resolved`, async () => {
				const a = await attach();
				const b = await attach();
				const fake = queries[0] as FakeQuery;
				const { result } = fake.ask(toolName, { command: "ls" }, "toolu_d", SUGGESTION);
				await vi.waitFor(() =>
					expect(ofType(b, "permission.requested")).toHaveLength(1),
				);
				a.send({ type: "permission.answer", id: "toolu_d", optionId });
				await result;
				for (const client of [a, b]) {
					await vi.waitFor(() =>
						expect(resolved(client)).toEqual([{ id: "toolu_d", decision }]),
					);
				}
			});
		}

		test("keeping planning sends denied", async () => {
			const a = await attach();
			const fake = queries[0] as FakeQuery;
			const { result } = fake.ask("ExitPlanMode", { plan: "x" }, "toolu_plan");
			await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
			a.send({ type: "permission.answer", id: "toolu_plan", optionId: "deny" });
			await result;
			await vi.waitFor(() =>
				expect(resolved(a)).toEqual([{ id: "toolu_plan", decision: "denied" }]),
			);
		});

		test("a cancelled card and one cleared by the session ending carry no decision", async () => {
			const a = await attach();
			const fake = queries[0] as FakeQuery;
			const cancelled = fake.ask("Bash", { command: "ls" }, "toolu_c");
			await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
			cancelled.controller.abort();
			await cancelled.result;
			fake.ask("Bash", { command: "ls" }, "toolu_e");
			await vi.waitFor(() =>
				expect(ofType(a, "permission.requested")).toHaveLength(1 + 1),
			);
			fake.emit({ type: "result", subtype: "success", is_error: false } as never);
			fake.close();
			await vi.waitFor(() => expect(ofType(a, "card.resolved")).toHaveLength(2));
			expect(resolved(a)).toEqual([
				{ id: "toolu_c", decision: undefined },
				{ id: "toolu_e", decision: undefined },
			]);
			expect(ofType(a, "card.resolved").every((e) => !("decision" in e))).toBe(true);
		});

		test("a browser that attaches later gets the decision after the replay, for calls the history shows", async () => {
			transcript = async () => callsTo("toolu_r");
			const a = await attach();
			const fake = queries[0] as FakeQuery;
			const { result } = fake.ask("Bash", { command: "ls" }, "toolu_r");
			const other = fake.ask("Bash", { command: "ls" }, "toolu_unseen");
			await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(2));
			a.send({ type: "permission.answer", id: "toolu_r", optionId: "allow" });
			a.send({ type: "permission.answer", id: "toolu_unseen", optionId: "deny" });
			await Promise.all([result, other.result]);
			await vi.waitFor(() => expect(ofType(a, "card.resolved")).toHaveLength(2));

			const late = await attach();
			await vi.waitFor(() => expect(ofType(late, "settings")).toHaveLength(1));
			expect(resolved(late)).toEqual([{ id: "toolu_r", decision: "allowed" }]);
			const types = late.events.map((event) => event.type);
			expect(types.indexOf("card.resolved")).toBeGreaterThan(
				types.indexOf("tool.started"),
			);
		});

		test("/clear forgets the decisions", async () => {
			const NEW = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
			transcript = async () => callsTo("toolu_f");
			const a = await attach();
			const fake = queries[0] as FakeQuery;
			const { result } = fake.ask("Bash", { command: "ls" }, "toolu_f");
			await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
			a.send({ type: "permission.answer", id: "toolu_f", optionId: "allow" });
			await result;
			fake.emit({
				type: "system",
				subtype: "init",
				session_id: NEW,
				model: "m",
				permissionMode: "default",
			} as never);
			await vi.waitFor(() => expect(ofType(a, "snapshot")).toHaveLength(2));

			const late = await attach();
			await vi.waitFor(() => expect(ofType(late, "settings")).toHaveLength(1));
			expect(ofType(late, "card.resolved")).toEqual([]);
		});

		test("a failed Always allow rule reports allowed, not allowedAlways", async () => {
			const a = await attach();
			const fake = queries[0] as FakeQuery;
			const { result } = fake.ask("Bash", { command: "ls" }, "toolu_g", SUGGESTION);
			await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
			fake.flagFailure = new Error("settings_not_applied");
			a.send({ type: "permission.answer", id: "toolu_g", optionId: "always" });
			await result;
			await vi.waitFor(() =>
				expect(resolved(a)).toEqual([{ id: "toolu_g", decision: "allowed" }]),
			);
		});
	});

	test("an aborted tool call clears its card", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result, controller } = fake.ask("Bash", { command: "ls" }, "toolu_x");
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
		controller.abort();
		expect((await result).behavior).toBe("deny");
		await vi.waitFor(() => expect(ofType(a, "card.resolved")).toHaveLength(1));
	});
});

describe("session rules", () => {
	/** What Claude Code suggests for a `sed -i` call, as the real CLI sent it, plus a session rule. */
	const SED_SUGGESTIONS: PermissionUpdate[] = [
		{
			type: "addRules",
			rules: [{ toolName: "Bash", ruleContent: "sed -i 's/a/b/' a.txt" }],
			behavior: "allow",
			destination: "localSettings",
		},
		{
			type: "addRules",
			rules: [{ toolName: "Bash", ruleContent: "sed:*" }],
			behavior: "allow",
			destination: "session",
		},
		{ type: "setMode", mode: "acceptEdits", destination: "session" },
	];

	test("Always allow holds session rules in the host and hands the rest to the SDK", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result } = fake.ask(
			"Bash",
			{ command: "sed -i x" },
			"toolu_s",
			SED_SUGGESTIONS,
		);
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
		const card = ofType(a, "permission.requested")[0];
		expect(card?.options.find((option) => option.id === "always")?.label).toBe(
			`Always allow the command "sed -i 's/a/b/' a.txt" in this project, saved to your local project settings; "sed" commands in this session; file edits without asking in this session`,
		);
		a.send({ type: "permission.answer", id: "toolu_s", optionId: "always" });
		expect(await result).toEqual({
			behavior: "allow",
			updatedInput: { command: "sed -i x" },
			updatedPermissions: [SED_SUGGESTIONS[0], SED_SUGGESTIONS[2]],
		});
		expect(fake.calls).toEqual(['permissions:{"allow":["Bash(sed:*)"]}']);
		await vi.waitFor(() =>
			expect(ofType(a, "rules").at(-1)?.rules).toEqual([
				{ rule: "Bash(sed:*)", description: '"sed" commands in this session' },
			]),
		);

		// A browser attaching later is told the rules in force.
		const b = await attach();
		await vi.waitFor(() => expect(ofType(b, "rules").at(-1)?.rules).toHaveLength(1));

		a.send({ type: "rule.revoke", rule: "Bash(sed:*)" });
		await vi.waitFor(() => expect(fake.calls.at(-1)).toBe("permissions:null"));
		await vi.waitFor(() => expect(ofType(b, "rules").at(-1)?.rules).toEqual([]));
	});

	test("revoking one of two rules keeps the other in force", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		for (const [id, content] of [
			["toolu_1", "sed:*"],
			["toolu_2", "ls:*"],
		] as const) {
			const { result } = fake.ask("Bash", { command: content }, id, [
				{
					type: "addRules",
					rules: [{ toolName: "Bash", ruleContent: content }],
					behavior: "allow",
					destination: "session",
				},
			]);
			await vi.waitFor(() =>
				expect(ofType(a, "permission.requested").some((c) => c.id === id)).toBe(true),
			);
			a.send({ type: "permission.answer", id, optionId: "always" });
			expect(await result).toEqual({
				behavior: "allow",
				updatedInput: { command: content },
			});
		}
		a.send({ type: "rule.revoke", rule: "Bash(sed:*)" });
		await vi.waitFor(() =>
			expect(fake.calls.at(-1)).toBe('permissions:{"allow":["Bash(ls:*)"]}'),
		);
		a.send({ type: "rule.revoke", rule: "Bash(unknown)" });
		await vi.waitFor(() => expect(ofType(a, "rules").at(-1)?.rules).toHaveLength(1));
		expect(fake.calls.filter((call) => call.startsWith("permissions"))).toHaveLength(3);
	});

	/** Ask for a Bash command whose Always allow grants `content` for the session. */
	async function askSessionRule(
		a: Client,
		fake: FakeQuery,
		id: string,
		content: string,
	) {
		const asked = fake.ask("Bash", { command: content }, id, [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: content }],
				behavior: "allow",
				destination: "session",
			},
		]);
		await vi.waitFor(() =>
			expect(ofType(a, "permission.requested").some((c) => c.id === id)).toBe(true),
		);
		return { result: asked.result };
	}

	test("two Always allow answers sent together keep both rules", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result: first } = await askSessionRule(a, fake, "toolu_1", "sed:*");
		const { result: second } = await askSessionRule(a, fake, "toolu_2", "grep:*");
		let release = () => {};
		fake.flagGate = new Promise((resolve) => {
			release = resolve;
		});
		a.send({ type: "permission.answer", id: "toolu_1", optionId: "always" });
		a.send({ type: "permission.answer", id: "toolu_2", optionId: "always" });
		await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
		release();
		await Promise.all([first, second]);
		await vi.waitFor(() =>
			expect(fake.flags.permissions).toEqual({
				allow: ["Bash(sed:*)", "Bash(grep:*)"],
			}),
		);
		await vi.waitFor(() =>
			expect(
				ofType(a, "rules")
					.at(-1)
					?.rules.map((held) => held.rule),
			).toEqual(["Bash(sed:*)", "Bash(grep:*)"]),
		);
	});

	test("a revoke sent while a grant is waiting stays revoked", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result: first } = await askSessionRule(a, fake, "toolu_1", "rm:*");
		a.send({ type: "permission.answer", id: "toolu_1", optionId: "always" });
		await first;
		await vi.waitFor(() =>
			expect(fake.flags.permissions).toEqual({ allow: ["Bash(rm:*)"] }),
		);

		const { result: second } = await askSessionRule(a, fake, "toolu_2", "ls:*");
		let release = () => {};
		fake.flagGate = new Promise((resolve) => {
			release = resolve;
		});
		a.send({ type: "permission.answer", id: "toolu_2", optionId: "always" });
		a.send({ type: "rule.revoke", rule: "Bash(rm:*)" });
		await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
		release();
		await second;
		await vi.waitFor(() => expect(fake.calls).toHaveLength(3));
		await vi.waitFor(() =>
			expect(fake.flags.permissions).toEqual({ allow: ["Bash(ls:*)"] }),
		);
		await vi.waitFor(() =>
			expect(
				ofType(a, "rules")
					.at(-1)
					?.rules.map((held) => held.rule),
			).toEqual(["Bash(ls:*)"]),
		);
	});

	test("a grant that fails still runs the tool once and says the rule was not saved", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result } = await askSessionRule(a, fake, "toolu_1", "sed:*");
		fake.flagFailure = new Error("settings_not_applied");
		a.send({ type: "permission.answer", id: "toolu_1", optionId: "always" });
		expect((await result).behavior).toBe("allow");
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		expect(ofType(a, "error")[0]?.message).toBe(
			"Allowed this once. The Always allow rule could not be saved, so Claude will ask again next time.",
		);
		expect(ofType(a, "rules").at(-1)?.rules).toEqual([]);
	});

	// The SDK shallow-merges flag settings by top-level key, so an effort
	// change leaves the session rules in force.
	test("changing effort keeps the session rules", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const { result } = await askSessionRule(a, fake, "toolu_1", "sed:*");
		a.send({ type: "permission.answer", id: "toolu_1", optionId: "always" });
		await result;
		a.send({ type: "set", effort: "low" });
		await vi.waitFor(() => expect(fake.calls.at(-1)).toBe("effort:low"));
		await vi.waitFor(() => expect(fake.flags.effortLevel).toBe("low"));
		expect(fake.flags.permissions).toEqual({ allow: ["Bash(sed:*)"] });
		expect(ofType(a, "rules").at(-1)?.rules).toHaveLength(1);
	});

	test("a mode change Claude makes mid-turn reaches the picker", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "system",
			subtype: "status",
			status: null,
			permissionMode: "acceptEdits",
		} as never);
		await vi.waitFor(() =>
			expect(ofType(a, "settings").at(-1)).toMatchObject({ mode: "acceptEdits" }),
		);
	});
});

describe("messages and controls", () => {
	test("send echoes the message, starts a turn and reaches the SDK", async () => {
		const a = await attach();
		a.send({ type: "send", text: "hello", attachments: [] });
		const fake = queries[0] as FakeQuery;
		await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
		expect(fake.sent[0]?.message).toEqual({
			role: "user",
			content: [{ type: "text", text: "hello" }],
		});
		await vi.waitFor(() => expect(ofType(a, "turn.started")).toHaveLength(2));
		expect(ofType(a, "message").at(-1)).toMatchObject({
			role: "user",
			markdown: "hello",
		});

		fake.emit({ type: "result", subtype: "success", is_error: false } as never);
		await vi.waitFor(() => expect(ofType(a, "turn.finished")).toHaveLength(2));
		expect(ofType(a, "turn.finished").at(-1)).toMatchObject({ status: "done" });
		const started = ofType(a, "turn.started").at(-1)?.at ?? 0;
		expect(started).toBeGreaterThan(Date.parse("2026-11-07T10:00:00.000Z"));
		expect(ofType(a, "turn.finished").at(-1)?.at).toBeGreaterThanOrEqual(started);
	});

	test("an image a tool returns over the cap arrives as imageOmitted, not a dropped frame", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "user",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_img",
						content: [
							{
								type: "image",
								source: {
									type: "base64",
									media_type: "image/png",
									data: "A".repeat(Math.ceil((MAX_CHAT_IMAGE_BYTES + 3) / 3) * 4),
								},
							},
						],
					},
				],
			},
			parent_tool_use_id: null,
		} as never);
		await vi.waitFor(() => expect(ofType(a, "tool.finished")).toHaveLength(1));
		expect(ofType(a, "tool.output")).toMatchObject([
			{ id: "toolu_img", part: { type: "imageOmitted", mediaType: "image/png" } },
		]);
	});

	test("a refused attachment is reported to the sender and nothing is sent", async () => {
		const a = await attach();
		a.send({ type: "send", text: "see", attachments: [{ path: "missing.png" }] });
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		expect(queries[0]?.sent).toHaveLength(0);
	});

	test("set goes through the SDK's setters and the new settings are sent", async () => {
		const a = await attach();
		a.send({ type: "set", model: "sonnet", effort: "low", mode: "plan" });
		const fake = queries[0] as FakeQuery;
		await vi.waitFor(() =>
			expect(fake.calls).toEqual(["model:sonnet", "effort:low", "mode:plan"]),
		);
		await vi.waitFor(() =>
			expect(ofType(a, "settings").at(-1)).toMatchObject({
				model: "sonnet",
				effort: "low",
				mode: "plan",
			}),
		);
	});

	test("interrupt stops the running turn", async () => {
		const a = await attach();
		a.send({ type: "send", text: "go", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "turn.started")).toHaveLength(2));
		a.send({ type: "interrupt" });
		const fake = queries[0] as FakeQuery;
		await vi.waitFor(() => expect(fake.calls).toContain("interrupt"));
		fake.emit({
			type: "result",
			subtype: "error_during_execution",
			is_error: true,
		} as never);
		await vi.waitFor(() =>
			expect(ofType(a, "turn.finished").at(-1)).toMatchObject({
				status: "interrupted",
			}),
		);
	});

	test("a malformed frame drops that attachment", async () => {
		const a = await attach();
		a.socket.write("{not json\n");
		await a.closed;
	});

	test("rate limit events reach the limits receiver", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "rate_limit_event",
			rate_limit_info: {
				status: "allowed",
				rateLimitType: "seven_day",
				utilization: 0.25,
				resetsAt: 1794200000,
			},
		} as never);
		await vi.waitFor(() =>
			expect(posted).toEqual([
				{ seven_day: { used_percentage: 25, resets_at: 1794200000 } },
			]),
		);
	});

	test("the turn in progress is in a new attachment's snapshot", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "stream_event",
			event: { type: "message_start", message: { id: "msg_1" } },
		} as never);
		fake.emit(delta("Work"));
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "snapshot")).toHaveLength(1));
		expect(ofType(a, "snapshot")[0]).toMatchObject({ turnRunning: true });
		// After the replay, the partial reply arrives as one delta.
		await vi.waitFor(() =>
			expect(ofType(a, "text.delta")).toEqual([
				expect.objectContaining({ messageId: "msg_1", text: "Work" }),
			]),
		);
		const types = a.events.map((event) => event.type);
		expect(types.indexOf("text.delta")).toBeGreaterThan(types.indexOf("message"));
		// The running turn is replayed without its finish.
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		expect(ofType(a, "turn.finished")).toHaveLength(0);
	});

	test("a session that ends clears its cards, finishes the turn and restarts on the next send", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		a.send({ type: "send", text: "go", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "turn.started")).toHaveLength(2));
		const { result } = fake.ask("Bash", { command: "ls" }, "toolu_end");
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
		fake.close();
		expect((await result).behavior).toBe("deny");
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		expect(ofType(a, "card.resolved")).toEqual([
			expect.objectContaining({ id: "toolu_end" }),
		]);
		expect(ofType(a, "turn.finished").at(-1)).toMatchObject({ status: "error" });
		a.send({ type: "send", text: "again", attachments: [] });
		a.send({ type: "send", text: "and again", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "message")).toHaveLength(4));
		// Both sends share the one restarted session.
		expect(queries).toHaveLength(2);
		await vi.waitFor(() => expect(queries[1]?.sent).toHaveLength(2));
	});
});

const INIT = {
	type: "system",
	subtype: "init",
	session_id: ID,
	model: "m",
	permissionMode: "default",
	slash_commands: ["compact", "config", "deploy", "login"],
	terminal_slash_commands: ["deploy"],
} as never;

const COMMANDS = [
	{ name: "compact", description: "Shrink the conversation", argumentHint: "[focus]" },
	{ name: "config", description: "Open settings", argumentHint: "" },
	{ name: "deploy", description: "Ship it", argumentHint: "" },
];

describe("slash commands", () => {
	test("init lists the commands with descriptions and marks the terminal-only ones", async () => {
		const fake = queries[0] as FakeQuery;
		fake.commandList = COMMANDS;
		const a = await attach();
		fake.emit(INIT);
		await vi.waitFor(() => expect(ofType(a, "commands")).toHaveLength(1));
		expect(ofType(a, "commands")[0]?.commands).toEqual([
			{
				name: "compact",
				description: "Shrink the conversation",
				argumentHint: "[focus]",
				terminalOnly: false,
				prefix: "/",
			},
			{ name: "config", description: "Open settings", terminalOnly: true, prefix: "/" },
			{ name: "deploy", description: "Ship it", terminalOnly: true, prefix: "/" },
			// The core adds the handoff to every agent's list (SPEC.md §10.8).
			HANDOFF_COMMAND_INFO,
		]);
	});

	test("a browser that attaches later gets the last known list, after the rules", async () => {
		const fake = queries[0] as FakeQuery;
		fake.commandList = COMMANDS;
		fake.emit(INIT);
		await vi.waitFor(async () => {
			const probe = await attach();
			await vi.waitFor(() => expect(ofType(probe, "rules")).toHaveLength(1));
			expect(ofType(probe, "commands")).toHaveLength(1);
		});
		const late = await attach();
		await vi.waitFor(() => expect(ofType(late, "commands")).toHaveLength(1));
		const types = late.events.map((event) => event.type);
		expect(types.indexOf("commands")).toBeGreaterThan(types.indexOf("rules"));
	});

	test("a commands_changed message replaces the list for every browser; an equal list is not resent", async () => {
		const fake = queries[0] as FakeQuery;
		fake.commandList = COMMANDS;
		const a = await attach();
		const b = await attach();
		fake.emit(INIT);
		await vi.waitFor(() => expect(ofType(b, "commands")).toHaveLength(1));
		fake.emit({
			type: "system",
			subtype: "commands_changed",
			commands: [{ name: "review", description: "Review a PR", argumentHint: "<pr>" }],
		} as never);
		await vi.waitFor(() => expect(ofType(a, "commands")).toHaveLength(2));
		await vi.waitFor(() => expect(ofType(b, "commands")).toHaveLength(2));
		expect(ofType(a, "commands")[1]?.commands).toEqual([
			{
				name: "review",
				description: "Review a PR",
				argumentHint: "<pr>",
				terminalOnly: false,
				prefix: "/",
			},
			HANDOFF_COMMAND_INFO,
		]);
		fake.emit({
			type: "system",
			subtype: "commands_changed",
			commands: [{ name: "review", description: "Review a PR", argumentHint: "<pr>" }],
		} as never);
		fake.emit(INIT);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(ofType(a, "commands")).toHaveLength(3);
	});

	test("when the descriptions cannot be read, init's names are listed without them", async () => {
		const fake = queries[0] as FakeQuery;
		fake.commandFailure = new Error("no answer");
		const a = await attach();
		fake.emit(INIT);
		await vi.waitFor(() => expect(ofType(a, "commands")).toHaveLength(1));
		expect(
			ofType(a, "commands")[0]?.commands.map((c) => [c.name, c.terminalOnly]),
		).toEqual([
			["compact", false],
			["config", true],
			["deploy", true],
			["login", true],
			["handoff", false],
		]);
		expect(ofType(a, "commands")[0]?.commands[0]?.description).toBe("");
	});
});

describe("permission answers", () => {
	test("an answer carrying a message and a mode, and one carrying neither, both settle the card", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const first = fake.ask("ExitPlanMode", { plan: "p" }, "toolu_plan1");
		const second = fake.ask("ExitPlanMode", { plan: "p" }, "toolu_plan2");
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(2));
		a.send({
			type: "permission.answer",
			id: "toolu_plan1",
			optionId: "allow-accept-edits",
			mode: "acceptEdits",
			message: "go on",
		});
		a.send({
			type: "permission.answer",
			id: "toolu_plan2",
			optionId: "allow-ask-edits",
		});
		expect((await first.result).behavior).toBe("allow");
		expect((await second.result).behavior).toBe("allow");
	});

	test("a plan's mode comes from the option, never from a mode an older browser sends", async () => {
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		const asked = fake.ask("ExitPlanMode", { plan: "p" }, "toolu_plan3");
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(1));
		a.send({
			type: "permission.answer",
			id: "toolu_plan3",
			optionId: "allow-ask-edits",
			mode: "acceptEdits",
		});
		expect(await asked.result).toMatchObject({
			behavior: "allow",
			updatedPermissions: [
				{ type: "setMode", mode: "default", destination: "session" },
			],
		});
	});
});

describe("plan usage", () => {
	const usage = (utilization: number, resets: string) => ({
		rate_limits_available: true,
		rate_limits: { seven_day: { utilization, resets_at: resets } },
	});

	test("the seven-day figure is read when the session starts and after each result, without the transcript scan", async () => {
		const fake = queries[0] as FakeQuery;
		await vi.waitFor(() => expect(fake.usageCalls).toHaveLength(1));
		expect(fake.usageCalls[0]).toEqual({ skipBehaviors: true });
		expect(posted).toEqual([]);

		fake.usage = usage(41.26, "2026-12-01T09:00:00Z");
		fake.emit({ type: "result", subtype: "success", is_error: false } as never);
		await vi.waitFor(() =>
			expect(posted).toEqual([
				{ seven_day: { used_percentage: 41.3, resets_at: 1796115600 } },
			]),
		);
		expect(fake.usageCalls).toHaveLength(2);
	});

	test("a failed request keeps the last figure and posts nothing", async () => {
		const fake = queries[0] as FakeQuery;
		fake.usage = usage(10, "2026-12-01T09:00:00Z");
		fake.emit({ type: "result", subtype: "success", is_error: false } as never);
		await vi.waitFor(() => expect(posted).toHaveLength(1));
		fake.usageFailure = new Error("offline");
		fake.emit({ type: "result", subtype: "success", is_error: false } as never);
		await vi.waitFor(() => expect(fake.usageCalls).toHaveLength(3));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(posted).toHaveLength(1);
	});

	test("a session on an API key posts nothing", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({ type: "result", subtype: "success", is_error: false } as never);
		await vi.waitFor(() => expect(fake.usageCalls).toHaveLength(2));
		expect(posted).toEqual([]);
	});
});

describe("context usage", () => {
	const assistant = (usage: Record<string, unknown>, parent: string | null = null) =>
		({
			type: "assistant",
			parent_tool_use_id: parent,
			session_id: ID,
			uuid: randomUUID(),
			message: {
				id: `msg-${randomUUID()}`,
				role: "assistant",
				model: "claude-opus-5-5",
				content: [],
				usage,
			},
		}) as never;

	test("each main-thread request sends the context in use and the cache clock; a subagent's does not", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const before = Date.now();
		fake.emit(
			assistant({
				input_tokens: 10,
				output_tokens: 5,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 1000,
				cache_creation: {
					ephemeral_1h_input_tokens: 1000,
					ephemeral_5m_input_tokens: 0,
				},
			}),
		);
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		const first = ofType(a, "context")[0];
		expect(first?.now).toBeGreaterThanOrEqual(before);
		expect(first?.usedTokens).toBe(1015);
		expect(first?.windowTokens).toBeNull();
		expect(first?.cache?.ttlSeconds).toBe(3600);
		expect(first?.cache?.at).toBeGreaterThanOrEqual(before);

		fake.emit(assistant({ input_tokens: 99999, output_tokens: 1 }, "toolu_sub"));
		fake.contextWindow = 200000;
		fake.emit({
			type: "result",
			subtype: "success",
			is_error: false,
			modelUsage: {},
		} as never);
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(2));
		expect(ofType(a, "context")[1]).toMatchObject({
			usedTokens: 1015,
			windowTokens: 200000,
		});
	});

	test("a compact boundary restarts the growth counts from the next figures (SPEC.md 10.8)", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		fake.emit(assistant({ input_tokens: 1000, output_tokens: 15 }));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		expect(ofType(a, "context")[0]?.growth?.startTokens).toBe(1015);
		fake.emit({ type: "system", subtype: "compact_boundary" } as never);
		// Under the old start, but not half the last figure: only the signal says it was a compaction.
		fake.emit(assistant({ input_tokens: 690, output_tokens: 10 }));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(2));
		expect(ofType(a, "context")[1]?.growth).toEqual({
			startTokens: 700,
			messages: 0,
			requests: 0,
			firstMessageTokens: 0,
			firstMessageRequests: 0,
			doneMessages: 0,
			doneTokens: 0,
			doneRequests: 0,
		});
	});

	test("/mcp is not counted as a message in the fresh-chat estimate (SPEC.md 10.8)", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		fake.emit(assistant({ input_tokens: 1000, output_tokens: 15 }));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		a.send({ type: "send", text: "hi", attachments: [] });
		await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
		const lists = ofType(a, "mcp").length;
		fake.mcpRows = [{ name: "docs", status: "connected" }];
		a.send({ type: "send", text: "/mcp", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "mcp").length).toBeGreaterThan(lists));
		fake.emit(assistant({ input_tokens: 1100, output_tokens: 15 }));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(2));
		expect(ofType(a, "context")[1]?.growth?.messages).toBe(1);
	});

	test("the repeats the SDK sends for each content block of one response count once", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const block = assistant({
			input_tokens: 10,
			output_tokens: 5,
			cache_read_input_tokens: 50,
		});
		fake.emit(block);
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 5));
		const again = block as unknown as { message: object; uuid: string };
		fake.emit({ ...again, uuid: randomUUID(), message: { ...again.message } } as never);
		fake.emit(
			assistant({ input_tokens: 10, output_tokens: 9, cache_read_input_tokens: 50 }),
		);
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(2));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ofType(a, "context")).toHaveLength(2);
		expect(ofType(a, "context")[1]?.usedTokens).toBe(69);
	});

	test("without getContextUsage the window comes from the result's modelUsage", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		fake.emit(assistant({ input_tokens: 10, output_tokens: 5 }));
		fake.emit({
			type: "result",
			subtype: "success",
			is_error: false,
			modelUsage: { "claude-opus-5-5": { contextWindow: 1000000 } },
		} as never);
		await vi.waitFor(() =>
			expect(ofType(a, "context").at(-1)).toEqual(
				expect.objectContaining({ usedTokens: 15, windowTokens: 1000000, cache: null }),
			),
		);
	});

	test("a later attach gets the live figure at once", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		fake.emit(
			assistant({ input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 90 }),
		);
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		const b = await attach();
		await vi.waitFor(() => expect(ofType(b, "context")).toHaveLength(1));
		expect(ofType(b, "context")[0]).toMatchObject({
			usedTokens: 100,
			cache: { ttlSeconds: 300 },
		});
		const types = b.events.map((event) => event.type);
		expect(types.indexOf("context")).toBeGreaterThan(types.indexOf("snapshot"));
	});

	test("before any request, an attach works the figure out from the transcript, with the cache unknown", async () => {
		transcript = async () => [
			...EARLIER,
			{
				type: "assistant",
				uuid: "a1",
				session_id: ID,
				parent_tool_use_id: null,
				parent_agent_id: null,
				message: {
					usage: { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 500 },
				},
			} as SessionMessage,
		];
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		expect(ofType(a, "context")[0]).toMatchObject({
			usedTokens: 522,
			windowTokens: null,
			cache: null,
		});
	});

	describe("a chat resumed with saved figures (SPEC.md §10.8)", () => {
		const saved = (cacheAt: number) => ({
			usedTokens: 84_000,
			windowTokens: 1_000_000,
			cache: { at: cacheAt, ttlSeconds: 3600 as const },
			model: "claude-opus-5-5",
		});
		const restart = async (cacheAt: number) => {
			await host.stop();
			queries = [];
			await writeAutoHandoff(dir, ID, {
				written: false,
				figures: saved(cacheAt),
				notices: [],
			});
			startWindow = 1_000_000;
			host = makeHost();
			await host.start();
		};

		test("before any new message, the context event carries the saved count, window, cache and model", async () => {
			const at = Date.now() - 60_000;
			await restart(at);
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "context").length).toBeGreaterThan(0));
			// Let a late window read land, which must not put the count back to 0.
			await new Promise((resolve) => setTimeout(resolve, 20));
			for (const event of ofType(a, "context")) {
				expect(event).toMatchObject(saved(at));
			}
		});

		test("a saved cache whose cold time has passed is sent as it was, so the meter reads cold", async () => {
			const at = Date.now() - 2 * 3600_000;
			await restart(at);
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "context").length).toBeGreaterThan(0));
			const event = ofType(a, "context").at(-1);
			expect(event?.cache).toEqual({ at, ttlSeconds: 3600 });
			// Cold on the host's own clock, which the event carries for the browser.
			expect((event?.cache?.at ?? 0) + 3600_000).toBeLessThan(event?.now ?? 0);
		});

		test("a record with no figures starts as before, from the transcript", async () => {
			await host.stop();
			queries = [];
			await writeAutoHandoff(dir, ID, { written: false, figures: null, notices: [] });
			host = makeHost();
			await host.start();
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(ofType(a, "context")).toEqual([]);
		});

		test("a swap from the other agent does not show that agent's saved figures", async () => {
			await host.stop();
			queries = [];
			await writeAutoHandoff(dir, ID, {
				written: false,
				figures: saved(Date.now()),
				notices: [],
			});
			host = new ChatHost({
				terminalId: ID,
				projectDir: join(dir, "projects", "demo"),
				homeDir: dir,
				socketDir: join(dir, "chat"),
				log: silentLogger(),
				postLimits: async () => undefined,
				postTitle: async () => undefined,
				sdk: sdk(),
				swap: { state: null, switched: true },
			});
			await host.start();
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(ofType(a, "context").map((event) => event.usedTokens)).not.toContain(
				84_000,
			);

			// A restart before the new agent's first turn seeds nothing either.
			await host.stop();
			expect((await readAutoHandoff(dir, ID))?.figures ?? null).toBeNull();
			queries = [];
			host = makeHost();
			await host.start();
			const b = await attach();
			await vi.waitFor(() => expect(ofType(b, "settings")).toHaveLength(1));
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(ofType(b, "context").map((event) => event.usedTokens)).not.toContain(
				84_000,
			);
		});

		test("the next request counts on from the saved figures", async () => {
			await restart(Date.now() - 2 * 3600_000);
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "context").length).toBeGreaterThan(0));
			const before = ofType(a, "context").length;
			(queries[0] as FakeQuery).emit(
				assistant({
					input_tokens: 10,
					output_tokens: 5,
					cache_creation_input_tokens: 90_000,
				}),
			);
			await vi.waitFor(() => expect(ofType(a, "context").length).toBe(before + 1));
			expect(ofType(a, "context").at(-1)).toMatchObject({
				usedTokens: 90_015,
				windowTokens: 1_000_000,
			});
		});
	});

	test("an attach to a chat whose window is not known yet gets no context event", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ofType(a, "context")).toEqual([]);
	});

	test("the window is read at start, so the context is empty in a known window before any reply", async () => {
		await host.stop();
		queries = [];
		host = makeHost();
		startWindow = 1_000_000;
		await host.start();
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		expect(ofType(a, "context")[0]).toMatchObject({
			usedTokens: 0,
			windowTokens: 1_000_000,
			cache: null,
		});
		// The first reply keeps the window.
		(queries[0] as FakeQuery).emit(assistant({ input_tokens: 10, output_tokens: 5 }));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(2));
		expect(ofType(a, "context")[1]).toMatchObject({
			usedTokens: 15,
			windowTokens: 1_000_000,
		});
	});

	test("an attach that finds the window unknown asks again, and a model change reads the new window", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		expect(ofType(a, "context")).toEqual([]);
		fake.contextWindow = 200_000;
		const b = await attach();
		await vi.waitFor(() =>
			expect(ofType(b, "context").at(-1)).toMatchObject({
				usedTokens: 0,
				windowTokens: 200_000,
			}),
		);
		fake.contextWindow = 1_000_000;
		b.send({ type: "set", model: "claude-opus-4-8" });
		await vi.waitFor(() =>
			expect(ofType(b, "context").at(-1)).toMatchObject({ windowTokens: 1_000_000 }),
		);
	});

	test("after /clear every attachment gets an empty context in the same window", async () => {
		const NEW = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
		const fake = queries[0] as FakeQuery;
		fake.contextWindow = 200_000;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(1));
		fake.emit(assistant({ input_tokens: 10, output_tokens: 5 }));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(2));
		fake.emit({
			type: "system",
			subtype: "init",
			session_id: NEW,
			model: "m",
			permissionMode: "default",
		} as never);
		await vi.waitFor(() => expect(ofType(a, "snapshot")).toHaveLength(2));
		await vi.waitFor(() => expect(ofType(a, "context")).toHaveLength(3));
		expect(ofType(a, "context")[2]).toMatchObject({
			usedTokens: 0,
			windowTokens: 200_000,
		});
	});
});

describe("shell commands", () => {
	const result = (turns: number) =>
		({
			type: "result",
			subtype: "success",
			is_error: false,
			num_turns: turns,
		}) as never;

	test("a `!` command runs with no model, shows its output, and is appended without a turn", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		a.send({ type: "send", text: "  ! pwd; echo hi >&2; exit 4", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(2));
		const [running, done] = ofType(a, "shell");
		expect(running).toMatchObject({
			state: "running",
			command: "pwd; echo hi >&2; exit 4",
			output: "",
		});
		expect(done).toMatchObject({
			id: running?.id,
			state: "done",
			output: `${join(dir, "projects", "demo")}\nhi\n`,
			exitCode: 4,
			truncated: false,
		});
		await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
		expect(fake.sent[0]).toMatchObject({
			uuid: running?.id,
			shouldQuery: false,
			message: { content: "<bash-input>pwd; echo hi >&2; exit 4</bash-input>" },
		});
		expect(fake.sent[1]?.shouldQuery).toBe(false);
		expect(String(fake.sent[1]?.message.content)).toContain("Exit code 4");

		// Each append's empty result ends no turn, and the next real turn ends normally.
		fake.emit(result(0));
		fake.emit(result(0));
		a.send({ type: "send", text: "what did it print?", attachments: [] });
		await vi.waitFor(() => expect(fake.sent).toHaveLength(3));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ofType(a, "turn.finished")).toHaveLength(1);
		fake.emit(result(1));
		await vi.waitFor(() => expect(ofType(a, "turn.finished")).toHaveLength(2));
		expect(ofType(a, "turn.started")).toHaveLength(2);
	});

	test("Stop ends a running command at once and settles it as stopped", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		const started = Date.now();
		a.send({ type: "send", text: "!sleep 600", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(1));
		a.send({ type: "interrupt" });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(2));
		expect(Date.now() - started).toBeLessThan(5000);
		expect(ofType(a, "shell")[1]).toMatchObject({ state: "done", exitCode: null });
		await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
		expect(String(fake.sent[1]?.message.content)).toContain(
			"<bash-stderr>Stopped</bash-stderr>",
		);
		a.send({ type: "send", text: "hello", attachments: [] });
		await vi.waitFor(() => expect(fake.sent).toHaveLength(3));
		expect(ofType(a, "error")).toHaveLength(0);
	});

	test("a `!` sent while a message is still being read in is refused", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		a.send({ type: "send", text: "hello", attachments: [] });
		a.send({ type: "send", text: "!ls", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		expect(ofType(a, "error")[0]?.message).toMatch(/while Claude is working/);
		expect(ofType(a, "shell")).toHaveLength(0);
	});

	test("a `!` command is refused while Claude is working", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		a.send({ type: "send", text: "hello", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "turn.started")).toHaveLength(2));
		a.send({ type: "send", text: "!ls", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		expect(ofType(a, "error")[0]?.message).toMatch(/while Claude is working/);
		expect(ofType(a, "shell")).toHaveLength(0);
		expect((queries[0] as FakeQuery).sent).toHaveLength(1);
	});

	test("a message is refused while a command runs, and a late attachment sees it running", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		a.send({ type: "send", text: "!sleep 0.5; echo late", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(1));
		a.send({ type: "send", text: "hello", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		const b = await attach();
		await vi.waitFor(() =>
			expect(ofType(b, "shell")[0]).toMatchObject({ state: "running" }),
		);
		await vi.waitFor(() =>
			expect(ofType(b, "shell").at(-1)).toMatchObject({
				state: "done",
				output: "late\n",
			}),
		);
		expect(ofType(a, "turn.started")).toHaveLength(1);
	});

	test("a turn that starts while a command runs gets its appends only after it ends", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		a.send({ type: "send", text: "!sleep 0.3; echo x", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(1));
		// A background subagent finishing starts a turn of its own.
		fake.emit(delta("subagent done"));
		await vi.waitFor(() => expect(ofType(a, "turn.started")).toHaveLength(2));
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(2));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fake.sent).toHaveLength(0);
		fake.emit(result(1));
		await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
		expect(fake.sent.every((message) => message.shouldQuery === false)).toBe(true);
		expect(ofType(a, "turn.finished")).toHaveLength(2);
	});

	test("a command with attachments, or one that is too long, is refused", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		a.send({ type: "send", text: `!echo ${"x".repeat(5000)}`, attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(1));
		expect(ofType(a, "shell")).toHaveLength(0);
	});

	test("a command past the time limit is killed and reported with no exit code", async () => {
		await host.stop();
		queries = [];
		host = new ChatHost({
			terminalId: ID,
			projectDir: join(dir, "projects", "demo"),
			homeDir: dir,
			socketDir: join(dir, "chat"),
			log: silentLogger(),
			postLimits: async () => undefined,
			postTitle: async () => undefined,
			sdk: sdk(),
			shellTimeoutMs: 2000,
		});
		await host.start();
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		a.send({ type: "send", text: "!echo begun; sleep 30", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(2), {
			timeout: 10_000,
		});
		expect(ofType(a, "shell")[1]).toMatchObject({ output: "begun\n", exitCode: null });
		await vi.waitFor(() => expect((queries[0] as FakeQuery).sent).toHaveLength(2));
		expect(String((queries[0] as FakeQuery).sent[1]?.message.content)).toContain(
			"time limit",
		);
	});

	test("neither the command nor its output is logged", async () => {
		await host.stop();
		queries = [];
		const { logger, lines } = collectingLogger("debug");
		host = new ChatHost({
			terminalId: ID,
			projectDir: join(dir, "projects", "demo"),
			homeDir: dir,
			socketDir: join(dir, "chat"),
			log: logger,
			postLimits: async () => undefined,
			postTitle: async () => undefined,
			sdk: sdk(),
		});
		await host.start();
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		a.send({ type: "send", text: "!echo SECRET-$((40+2))-MARK", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "shell")).toHaveLength(2));
		expect(ofType(a, "shell")[1]?.output).toBe("SECRET-42-MARK\n");
		expect(JSON.stringify(lines)).not.toMatch(/SECRET/);
	});
});

describe("models", () => {
	const row = (value: string, extra: Record<string, unknown> = {}) => ({
		value,
		resolvedModel: `claude-${value}-5-5`,
		displayName: `${value} 5.5`,
		description: "A model",
		supportsEffort: true,
		supportsAutoMode: true,
		...extra,
	});

	async function startWith(models: Record<string, unknown>[] | null) {
		await host.stop();
		queries = [];
		startModels = models;
		host = makeHost();
		await host.start();
		return queries[0] as FakeQuery;
	}

	test("a new chat starts at Opus, Medium and Auto, and starts Claude with them", async () => {
		const options = queries[0]?.options;
		expect(options?.model).toBe("opus");
		expect(options?.effort).toBe("medium");
		expect(options?.permissionMode).toBe("auto");
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		expect(ofType(a, "settings")[0]).toMatchObject({
			model: "opus",
			effort: "medium",
			mode: "auto",
		});
	});

	test("the list Claude Code gives arrives before the settings, trimmed to what the contract takes", async () => {
		await startWith([
			row("opus"),
			row("Not Valid"),
			row("haiku", { supportsAutoMode: undefined, description: "d".repeat(500) }),
		]);
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const [models] = ofType(a, "models");
		expect(models?.models.map((m) => m.value)).toEqual(["opus", "haiku"]);
		expect(models?.models[0]).toMatchObject({
			resolvedModel: "claude-opus-5-5",
			displayName: "opus 5.5",
			supportsAutoMode: true,
		});
		expect(models?.models[1]?.supportsAutoMode).toBe(false);
		expect(models?.models[1]?.description).toHaveLength(300);
		const kinds = a.events.map((e) => e.type);
		expect(kinds.indexOf("models")).toBeLessThan(kinds.indexOf("settings"));
	});

	test("at most 50 rows are sent", async () => {
		await startWith(Array.from({ length: 60 }, (_, index) => row(`m${index}`)));
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
		expect(ofType(a, "models")[0]?.models).toHaveLength(50);
	});

	test("when the list cannot be read no models event is sent, and a later attach tries again", async () => {
		const fake = await startWith(null);
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ofType(a, "models")).toEqual([]);
		fake.modelRows = [row("opus")];
		const b = await attach();
		await vi.waitFor(() => expect(ofType(b, "models")).toHaveLength(1));
		// The earlier attachment hears of it too.
		await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
	});

	test("a new chat on a model without Auto starts at Ask", async () => {
		const fake = await startWith([row("opus", { supportsAutoMode: false })]);
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.mode).toBe("default"));
		expect(fake.calls).toContain("mode:default");
	});

	test("Auto stays when the model supports it, and a mode the student chose is not undone", async () => {
		const fake = await startWith([row("opus")]);
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
		expect(fake.calls).not.toContain("mode:default");
		a.send({ type: "set", mode: "plan" });
		await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.mode).toBe("plan"));
	});

	test("switching to a model without Auto while in Auto drops the chat to Ask", async () => {
		const fake = await startWith([
			row("opus"),
			row("haiku", { supportsAutoMode: false }),
		]);
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
		a.send({ type: "set", model: "haiku" });
		await vi.waitFor(() =>
			expect(ofType(a, "settings").at(-1)).toMatchObject({
				model: "haiku",
				mode: "default",
			}),
		);
		expect(fake.calls).toContain("mode:default");
		// Out of Auto, a switch leaves the mode the student chose.
		a.send({ type: "set", mode: "plan" });
		a.send({ type: "set", model: "opus" });
		a.send({ type: "set", model: "haiku" });
		await vi.waitFor(() =>
			expect(ofType(a, "settings").at(-1)).toMatchObject({
				model: "haiku",
				mode: "plan",
			}),
		);
	});

	test("a model the init message reports does not replace the value the student chose", async () => {
		const fake = await startWith([row("opus")]);
		const a = await attach();
		fake.emit({
			type: "system",
			subtype: "init",
			model: "claude-opus-5-5[1m]",
			permissionMode: "auto",
		} as never);
		await vi.waitFor(() => expect(ofType(a, "settings").length).toBeGreaterThan(0));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(ofType(a, "settings").at(-1)?.model).toBe("opus");
	});

	describe("a setting change the Claude host refuses", () => {
		const refusal = async (
			change: Record<string, string>,
			message: string,
			models: Record<string, unknown>[] = [
				row("opus", { supportedEffortLevels: ["low", "medium"] }),
			],
		) => {
			const fake = await startWith(models);
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
			await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
			const before = fake.calls.length;
			const settingsBefore = ofType(a, "settings").length;
			a.send({ type: "set", ...change } as never);
			await vi.waitFor(() =>
				expect(ofType(a, "error").map((e) => e.message)).toContain(message),
			);
			// Nothing was stored, broadcast or passed to the SDK.
			expect(fake.calls.length).toBe(before);
			expect(ofType(a, "settings")).toHaveLength(settingsBefore);
			return { fake, a };
		};

		test("a mode Claude does not offer", async () => {
			await refusal({ mode: "onRequest" }, "Claude has no such permission mode.");
		});

		test("an effort the current model does not offer", async () => {
			const { fake } = await refusal(
				{ effort: "max" },
				"This model does not offer that effort.",
			);
			expect(fake.flags.effortLevel).toBeUndefined();
		});

		test("an effort the SDK has no level for, even when the model lists it", async () => {
			const { fake } = await refusal(
				{ effort: "ultra" },
				"This model does not offer that effort.",
				[row("opus", { supportedEffortLevels: ["low", "ultra"] })],
			);
			expect(fake.calls.filter((call) => call.startsWith("effort:"))).toEqual([]);
		});

		test("a refused part leaves the rest of the change unapplied", async () => {
			const { fake } = await refusal(
				{ model: "opus", effort: "max" },
				"This model does not offer that effort.",
			);
			expect(fake.calls).not.toContain("model:opus");
		});

		test("an effort is checked against the model it arrives with", async () => {
			const fake = await startWith([
				row("opus", { supportedEffortLevels: ["low", "medium"] }),
				row("sonnet", { supportedEffortLevels: ["low", "max"] }),
			]);
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
			a.send({ type: "set", model: "sonnet", effort: "max" });
			await vi.waitFor(() =>
				expect(ofType(a, "settings").at(-1)).toMatchObject({
					model: "sonnet",
					effort: "max",
				}),
			);
			expect(fake.calls).toContain("effort:max");
		});
	});

	describe("the effort follows the model", () => {
		const twoModels = () => [
			row("opus", { supportedEffortLevels: ["low", "medium", "max"] }),
			row("sonnet", { supportedEffortLevels: ["low", "medium", "high"] }),
		];

		test("a model that does not offer the effort takes the chat to its default", async () => {
			const fake = await startWith(twoModels());
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
			a.send({ type: "set", effort: "max" });
			await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.effort).toBe("max"));
			a.send({ type: "set", model: "sonnet" });
			await vi.waitFor(() =>
				expect(ofType(a, "settings").at(-1)).toMatchObject({
					model: "sonnet",
					effort: "medium",
				}),
			);
			expect(fake.calls).toContain("effort:medium");
			// The next effort is checked against the new value, not the stale one.
			a.send({ type: "set", effort: "high" });
			await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.effort).toBe("high"));
		});

		test("a model that offers the effort keeps it", async () => {
			const fake = await startWith([
				...twoModels(),
				row("haiku", { supportedEffortLevels: ["low", "medium", "max"] }),
			]);
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
			a.send({ type: "set", effort: "max" });
			await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.effort).toBe("max"));
			const before = fake.calls.filter((call) => call.startsWith("effort:"));
			a.send({ type: "set", model: "haiku" });
			await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.model).toBe("haiku"));
			expect(ofType(a, "settings").at(-1)?.effort).toBe("max");
			expect(fake.calls.filter((call) => call.startsWith("effort:"))).toEqual(before);
		});

		test("a change that names the effort too keeps the named effort", async () => {
			await startWith(twoModels());
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
			a.send({ type: "set", effort: "max" });
			await vi.waitFor(() => expect(ofType(a, "settings").at(-1)?.effort).toBe("max"));
			a.send({ type: "set", model: "sonnet", effort: "high" });
			await vi.waitFor(() =>
				expect(ofType(a, "settings").at(-1)).toMatchObject({
					model: "sonnet",
					effort: "high",
				}),
			);
		});
	});

	describe("each kind of settings change, field by field", () => {
		const models = () => [
			row("opus", { supportedEffortLevels: ["low", "medium", "max"] }),
			row("sonnet", { supportedEffortLevels: ["low", "medium", "high"] }),
			row("haiku", {
				supportedEffortLevels: ["low", "medium"],
				supportsAutoMode: false,
			}),
		];

		/** A chat at Opus, Medium and Auto with the model list read, and its SDK calls cleared. */
		const ready = async () => {
			const fake = await startWith(models());
			const a = await attach();
			await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
			await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
			fake.calls.length = 0;
			return { fake, a };
		};

		/** Sends a change and waits for its broadcast; returns the SDK calls it made. */
		const change = async (fake: FakeQuery, a: Client, set: Record<string, string>) => {
			const before = fake.calls.length;
			const count = ofType(a, "settings").length;
			a.send({ type: "set", ...set });
			await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(count + 1));
			return {
				calls: fake.calls.slice(before),
				settings: ofType(a, "settings").at(-1),
			};
		};

		/**
		 * Sends a change that fails; returns the SDK calls it made and the
		 * settings broadcast before its error, if any.
		 */
		const failing = async (
			fake: FakeQuery,
			a: Client,
			set: Record<string, string>,
			message: string,
		) => {
			const before = fake.calls.length;
			const count = ofType(a, "settings").length;
			const errors = ofType(a, "error").length;
			a.send({ type: "set", ...set });
			await vi.waitFor(() => expect(ofType(a, "error")).toHaveLength(errors + 1));
			expect(ofType(a, "error").at(-1)?.message).toBe(message);
			return {
				calls: fake.calls.slice(before),
				broadcast: ofType(a, "settings").slice(count),
			};
		};

		/** What the agent holds now, as the next successful change broadcasts it. */
		const stored = async (fake: FakeQuery, a: Client) => {
			fake.modelFailure = null;
			fake.flagFailure = null;
			fake.modeFailure = null;
			return (await change(fake, a, {})).settings;
		};

		test("the model alone keeps an effort it offers, and an Auto chat stays at Auto unsent", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, { model: "sonnet" });
			expect(result.calls).toEqual(["model:sonnet"]);
			expect(result.settings).toMatchObject({
				agent: "claude",
				model: "sonnet",
				effort: "medium",
				mode: "auto",
			});
		});

		test("the model alone moves an effort it lacks to its default", async () => {
			const { fake, a } = await ready();
			await change(fake, a, { effort: "max" });
			const result = await change(fake, a, { model: "sonnet" });
			expect(result.calls).toEqual(["model:sonnet", "effort:medium"]);
			expect(result.settings).toMatchObject({ model: "sonnet", effort: "medium" });
		});

		test("a model without Auto takes an Auto chat to Ask", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, { model: "haiku" });
			expect(result.calls).toEqual(["model:haiku", "mode:default"]);
			expect(result.settings).toMatchObject({
				model: "haiku",
				effort: "medium",
				mode: "default",
			});
		});

		test("a model without Auto leaves a chat not at Auto where it is", async () => {
			const { fake, a } = await ready();
			await change(fake, a, { mode: "plan" });
			const result = await change(fake, a, { model: "haiku" });
			expect(result.calls).toEqual(["model:haiku"]);
			expect(result.settings).toMatchObject({ model: "haiku", mode: "plan" });
		});

		test("the effort alone", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, { effort: "low" });
			expect(result.calls).toEqual(["effort:low"]);
			expect(result.settings).toMatchObject({
				model: "opus",
				effort: "low",
				mode: "auto",
			});
		});

		test("the same effort again still goes to the SDK", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, { effort: "medium" });
			expect(result.calls).toEqual(["effort:medium"]);
			expect(result.settings).toMatchObject({ effort: "medium" });
		});

		test("the mode alone", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, { mode: "acceptEdits" });
			expect(result.calls).toEqual(["mode:acceptEdits"]);
			expect(result.settings).toMatchObject({
				model: "opus",
				effort: "medium",
				mode: "acceptEdits",
			});
		});

		test("a named mode wins over the move to Ask", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, { model: "haiku", mode: "plan" });
			expect(result.calls).toEqual(["model:haiku", "mode:plan"]);
			expect(result.settings).toMatchObject({ model: "haiku", mode: "plan" });
		});

		test("all three at once go to the SDK as model, effort, mode", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, {
				model: "sonnet",
				effort: "high",
				mode: "plan",
			});
			expect(result.calls).toEqual(["model:sonnet", "effort:high", "mode:plan"]);
			expect(result.settings).toMatchObject({
				model: "sonnet",
				effort: "high",
				mode: "plan",
			});
		});

		test("an empty change calls nothing and broadcasts the settings unchanged", async () => {
			const { fake, a } = await ready();
			const result = await change(fake, a, {});
			expect(result.calls).toEqual([]);
			expect(result.settings).toMatchObject({
				model: "opus",
				effort: "medium",
				mode: "auto",
			});
		});

		test("an invalid value calls nothing, stores nothing and broadcasts nothing", async () => {
			const { fake, a } = await ready();
			const result = await failing(
				fake,
				a,
				{ model: "haiku", effort: "max" },
				"This model does not offer that effort.",
			);
			expect(result).toEqual({ calls: [], broadcast: [] });
			expect(await stored(fake, a)).toMatchObject({
				model: "opus",
				effort: "medium",
				mode: "auto",
			});
		});

		test("setModel failing stores nothing and broadcasts nothing", async () => {
			const { fake, a } = await ready();
			fake.modelFailure = new Error("model_refused");
			const result = await failing(
				fake,
				a,
				{ model: "sonnet", effort: "high", mode: "plan" },
				"model_refused",
			);
			expect(result).toEqual({ calls: ["model:sonnet"], broadcast: [] });
			expect(await stored(fake, a)).toMatchObject({
				model: "opus",
				effort: "medium",
				mode: "auto",
			});
		});

		test("an effort alone failing stores nothing and broadcasts nothing", async () => {
			const { fake, a } = await ready();
			fake.flagFailure = new Error("settings_not_applied");
			const result = await failing(fake, a, { effort: "low" }, "settings_not_applied");
			expect(result).toEqual({ calls: ["effort:low"], broadcast: [] });
			expect(await stored(fake, a)).toMatchObject({
				model: "opus",
				effort: "medium",
				mode: "auto",
			});
		});

		test("an effort failing in a change with a mode and no model still sets the mode", async () => {
			const { fake, a } = await ready();
			fake.flagFailure = new Error("settings_not_applied");
			const result = await failing(
				fake,
				a,
				{ effort: "low", mode: "plan" },
				"settings_not_applied",
			);
			expect(result.calls).toEqual(["effort:low", "mode:plan"]);
			expect(result.broadcast).toMatchObject([
				{
					type: "settings",
					agent: "claude",
					model: "opus",
					effort: "medium",
					mode: "plan",
				},
			]);
		});

		test("applyFlagSettings failing after setModel still sets the mode and broadcasts both", async () => {
			const { fake, a } = await ready();
			fake.flagFailure = new Error("settings_not_applied");
			const result = await failing(
				fake,
				a,
				{ model: "sonnet", effort: "high", mode: "plan" },
				"settings_not_applied",
			);
			expect(result.calls).toEqual(["model:sonnet", "effort:high", "mode:plan"]);
			expect(result.broadcast).toMatchObject([
				{
					type: "settings",
					agent: "claude",
					model: "sonnet",
					effort: "medium",
					mode: "plan",
				},
			]);
		});

		test("an implied effort move failing on a model without Auto still takes the chat to Ask", async () => {
			const { fake, a } = await ready();
			await change(fake, a, { effort: "max" });
			fake.flagFailure = new Error("settings_not_applied");
			const result = await failing(fake, a, { model: "haiku" }, "settings_not_applied");
			expect(result.calls).toEqual(["model:haiku", "effort:medium", "mode:default"]);
			expect(result.broadcast).toMatchObject([
				{
					type: "settings",
					agent: "claude",
					model: "haiku",
					effort: "max",
					mode: "default",
				},
			]);
		});

		test("a change made while another is in flight is worked out after it, so it is not undone", async () => {
			const { fake, a } = await ready();
			let release = () => {};
			fake.modelGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			// Moving off Auto sends Ask after the model; the mode change that
			// follows must not be overridden by that Ask.
			a.send({ type: "set", model: "haiku" });
			await vi.waitFor(() => expect(fake.calls).toEqual(["model:haiku"]));
			a.send({ type: "set", mode: "plan" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(fake.calls).toEqual(["model:haiku"]);
			release();
			await vi.waitFor(() =>
				expect(ofType(a, "settings").at(-1)).toMatchObject({
					model: "haiku",
					mode: "plan",
				}),
			);
			expect(fake.calls).toEqual(["model:haiku", "mode:default", "mode:plan"]);
		});

		test("a change that fails does not stop the one queued behind it", async () => {
			const { fake, a } = await ready();
			let release = () => {};
			fake.modelGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			fake.modelFailure = new Error("model_refused");
			a.send({ type: "set", model: "sonnet" });
			await vi.waitFor(() => expect(fake.calls).toEqual(["model:sonnet"]));
			a.send({ type: "set", mode: "plan" });
			release();
			await vi.waitFor(() =>
				expect(ofType(a, "error").map((e) => e.message)).toEqual(["model_refused"]),
			);
			await vi.waitFor(() =>
				expect(ofType(a, "settings").at(-1)).toMatchObject({
					model: "opus",
					mode: "plan",
				}),
			);
			expect(fake.calls).toEqual(["model:sonnet", "mode:plan"]);
		});

		describe("a change that Claude never answers", () => {
			afterEach(() => {
				vi.useRealTimers();
			});

			/**
			 * Like vi.waitFor, but on the real clock: waitFor ticks the fake one
			 * while the socket is still delivering, which would run the limit out.
			 */
			const settle = async (check: () => void) => {
				for (let tries = 0; tries < 200; tries++) {
					try {
						return check();
					} catch {
						await new Promise((resolve) => setImmediate(resolve));
					}
				}
				check();
			};

			/** A model change that never settles until the test releases it. */
			const stall = (fake: FakeQuery) => {
				let release = () => {};
				fake.modelGate = new Promise<void>((resolve) => {
					release = resolve;
				});
				return () => release();
			};

			test("rejects its caller after the limit and lets the next change through", async () => {
				const { fake, a } = await ready();
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				stall(fake);
				a.send({ type: "set", model: "sonnet" });
				await settle(() => expect(fake.calls).toEqual(["model:sonnet"]));
				a.send({ type: "set", mode: "plan" });
				await vi.advanceTimersByTimeAsync(SETTINGS_CHANGE_TIMEOUT_MS - 1);
				expect(ofType(a, "error")).toEqual([]);
				expect(fake.calls).toEqual(["model:sonnet"]);
				await vi.advanceTimersByTimeAsync(1);
				await settle(() =>
					expect(ofType(a, "error").map((e) => e.message)).toEqual([
						"Claude did not answer the settings change in time. Try again.",
					]),
				);
				await settle(() =>
					expect(ofType(a, "settings").at(-1)).toMatchObject({
						model: "opus",
						mode: "plan",
					}),
				);
				expect(fake.calls).toEqual(["model:sonnet", "mode:plan"]);
			});

			test("writes and broadcasts nothing when it settles late", async () => {
				const { fake, a } = await ready();
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				const release = stall(fake);
				const broadcasts = ofType(a, "settings").length;
				a.send({ type: "set", model: "sonnet", effort: "high", mode: "plan" });
				await settle(() => expect(fake.calls).toEqual(["model:sonnet"]));
				await vi.advanceTimersByTimeAsync(SETTINGS_CHANGE_TIMEOUT_MS);
				await settle(() => expect(ofType(a, "error")).toHaveLength(1));
				release();
				await vi.advanceTimersByTimeAsync(0);
				await new Promise((resolve) => setImmediate(resolve));
				// Its remaining steps never ran, and nothing was stored or sent.
				expect(fake.calls).toEqual(["model:sonnet"]);
				expect(ofType(a, "settings")).toHaveLength(broadcasts);
				expect(await stored(fake, a)).toMatchObject({
					model: "opus",
					effort: "medium",
					mode: "auto",
				});
			});

			test("a new session's changes still wait behind the old session's, so none run at once", async () => {
				const { fake, a } = await ready();
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
				// X is stuck on the first session, and A is queued behind it.
				stall(fake);
				a.send({ type: "set", model: "sonnet" });
				await settle(() => expect(fake.calls).toEqual(["model:sonnet"]));
				a.send({ type: "set", mode: "plan" });
				// The first session ends and a second starts; B queues on it.
				fake.close();
				await settle(() => expect(ofType(a, "error")).toHaveLength(1));
				a.send({ type: "send", text: "again", attachments: [] });
				await settle(() => expect(queries).toHaveLength(2));
				const next = queries[1] as FakeQuery;
				let releaseA = () => {};
				next.modeGate = new Promise<void>((resolve) => {
					releaseA = resolve;
				});
				a.send({ type: "set", mode: "default" });
				await new Promise((resolve) => setImmediate(resolve));
				expect(next.calls).toEqual([]);
				// X times out: A starts on the second session and B still waits.
				await vi.advanceTimersByTimeAsync(SETTINGS_CHANGE_TIMEOUT_MS);
				await settle(() => expect(next.calls).toEqual(["mode:plan"]));
				await new Promise((resolve) => setImmediate(resolve));
				expect(next.calls).toEqual(["mode:plan"]);
				releaseA();
				await settle(() => expect(next.calls).toEqual(["mode:plan", "mode:default"]));
				await settle(() =>
					expect(ofType(a, "settings").at(-1)).toMatchObject({
						model: "opus",
						mode: "default",
					}),
				);
			});
		});

		test("setPermissionMode failing broadcasts the model and effort it took", async () => {
			const { fake, a } = await ready();
			fake.modeFailure = new Error("mode_refused");
			const result = await failing(
				fake,
				a,
				{ model: "sonnet", effort: "high", mode: "plan" },
				"mode_refused",
			);
			expect(result.calls).toEqual(["model:sonnet", "effort:high", "mode:plan"]);
			expect(result.broadcast).toMatchObject([
				{
					type: "settings",
					agent: "claude",
					model: "sonnet",
					effort: "high",
					mode: "auto",
				},
			]);
		});
	});

	test("choosing a pinned version sets that exact value", async () => {
		const a = await attach();
		a.send({ type: "set", model: "claude-opus-4-8" });
		const fake = queries[0] as FakeQuery;
		await vi.waitFor(() => expect(fake.calls).toContain("model:claude-opus-4-8"));
		await vi.waitFor(() =>
			expect(ofType(a, "settings").at(-1)?.model).toBe("claude-opus-4-8"),
		);
	});
});

describe("titles", () => {
	const result = { type: "result", subtype: "success", is_error: false } as never;

	test("a resumed chat publishes its title at start", async () => {
		await host.stop();
		queries = [];
		titles.set(ID, "Fix the login redirect");
		host = makeHost();
		await host.start();
		await vi.waitFor(() =>
			expect(postedTitles).toEqual([null, "Fix the login redirect"]),
		);
	});

	test("a title set with /rename is read back after the result and published once", async () => {
		const fake = queries[0] as FakeQuery;
		await vi.waitFor(() => expect(postedTitles).toEqual([null]));
		titles.set(ID, "Tidy\nthe   tests");
		fake.emit(result);
		await vi.waitFor(() => expect(postedTitles).toEqual([null, "Tidy the tests"]));
		fake.emit(result);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(postedTitles).toEqual([null, "Tidy the tests"]);
	});

	test("rename cleans the title, renames the session and publishes it", async () => {
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		client.send({ type: "rename", title: "  Grade\u0007 the\tquiz " });
		await vi.waitFor(() => expect(postedTitles.at(-1)).toBe("Grade the quiz"));
		expect(titles.get(ID)).toBe("Grade the quiz");
	});

	// A title only appended to the transcript is unknown to the running Claude
	// Code, whose later summaries push it out of the part the SDK reads.
	test("a rename tells the running Claude Code too, so its later turns keep the title", async () => {
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		client.send({ type: "rename", title: "Pelican plans" });
		await vi.waitFor(() => expect(postedTitles.at(-1)).toBe("Pelican plans"));
		expect(fake.liveRenames).toEqual([{ title: "Pelican plans", sessionId: ID }]);
	});

	test("an SDK without the in-session rename still renames through the transcript", async () => {
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		Object.assign(queries[0] as FakeQuery, { renameSession: undefined });
		client.send({ type: "rename", title: "Pelican plans" });
		await vi.waitFor(() => expect(ofType(client, "rename.result")).toHaveLength(1));
		expect(ofType(client, "rename.result")[0]).toEqual({
			type: "rename.result",
			ok: true,
		});
		expect(titles.get(ID)).toBe("Pelican plans");
		expect(postedTitles.at(-1)).toBe("Pelican plans");
	});

	test("an in-session rename that fails is swallowed and the rename still succeeds", async () => {
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		const fake = queries[0] as FakeQuery;
		fake.liveRenameFailure = new Error("session gone");
		client.send({ type: "rename", title: "Pelican plans" });
		await vi.waitFor(() => expect(ofType(client, "rename.result")).toHaveLength(1));
		expect(ofType(client, "rename.result")[0]).toEqual({
			type: "rename.result",
			ok: true,
		});
		expect(fake.liveRenames).toEqual([{ title: "Pelican plans", sessionId: ID }]);
		expect(titles.get(ID)).toBe("Pelican plans");
		expect(postedTitles.at(-1)).toBe("Pelican plans");
	});

	test("a title of only control characters and spaces is refused to the asker alone", async () => {
		const client = await attach();
		const other = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		await vi.waitFor(() => expect(ofType(other, "settings")).toHaveLength(1));
		client.send({ type: "rename", title: " \u0001 " });
		await vi.waitFor(() => expect(ofType(client, "rename.result")).toHaveLength(1));
		expect(ofType(client, "rename.result")[0]).toEqual({
			type: "rename.result",
			ok: false,
			message: "A title needs at least one letter or number.",
		});
		expect(ofType(client, "error")).toEqual([]);
		expect(ofType(other, "rename.result")).toEqual([]);
		expect(titles.has(ID)).toBe(false);
	});

	test("a rename that worked is confirmed to the asker alone, after the title is published", async () => {
		const client = await attach();
		const other = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		await vi.waitFor(() => expect(ofType(other, "settings")).toHaveLength(1));
		client.send({ type: "rename", title: "Quiz" });
		await vi.waitFor(() => expect(ofType(client, "rename.result")).toHaveLength(1));
		expect(ofType(client, "rename.result")[0]).toEqual({
			type: "rename.result",
			ok: true,
		});
		expect(postedTitles.at(-1)).toBe("Quiz");
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(ofType(other, "rename.result")).toEqual([]);
	});

	test("after /clear the new session's title is published, even when none", async () => {
		const NEW = "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e";
		titles.set(ID, "Old chat");
		const fake = queries[0] as FakeQuery;
		fake.emit(result);
		await vi.waitFor(() => expect(postedTitles.at(-1)).toBe("Old chat"));
		fake.emit({
			type: "system",
			subtype: "init",
			session_id: NEW,
			model: "m",
			permissionMode: "default",
		} as never);
		await vi.waitFor(() => expect(postedTitles.at(-1)).toBeNull());
	});
});

describe("subagents", () => {
	const AGENT_CALL = "toolu_agent";
	const subagentEntry = (
		uuid: string,
		type: "user" | "assistant",
		message: unknown,
	): SessionMessage =>
		({
			type,
			uuid,
			session_id: ID,
			message,
			parent_tool_use_id: AGENT_CALL,
			parent_agent_id: null,
			timestamp: "2026-11-11T10:00:00.000Z",
		}) as SessionMessage;
	const TRANSCRIPT = [
		subagentEntry("s1", "user", { role: "user", content: "Count the routes." }),
		subagentEntry("s2", "assistant", {
			id: "msg_s2",
			role: "assistant",
			content: [{ type: "text", text: "Counting now." }],
		}),
	];
	const frames = (client: Client) =>
		ofType(client, "subagent").map((frame) => frame.event);

	test("the session forwards each subagent's whole conversation", () => {
		expect(queries[0]?.options.forwardSubagentText).toBe(true);
	});

	test("a watch replays the transcript, then streams live events to that attachment only", async () => {
		subagentTranscripts.set("agent-1", TRANSCRIPT);
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "system",
			subtype: "task_started",
			task_id: "agent-1",
			tool_use_id: AGENT_CALL,
			description: "Count the routes",
		} as never);
		const watching = await attach();
		const other = await attach();
		await vi.waitFor(() => expect(ofType(other, "settings")).toHaveLength(1));
		watching.send({ type: "subagent.watch", toolUseId: AGENT_CALL });
		await vi.waitFor(() => expect(frames(watching)).toHaveLength(4));
		expect(frames(watching)).toMatchObject([
			{ type: "snapshot", seq: 0, cards: [], turnRunning: true, truncated: false },
			{ type: "turn.started", seq: 1 },
			{ type: "message", seq: 2, role: "user", markdown: "Count the routes." },
			{ type: "message", seq: 3, role: "assistant", markdown: "Counting now." },
		]);
		expect(ofType(watching, "subagent")[0]).toMatchObject({
			sessionId: ID,
			toolUseId: AGENT_CALL,
		});

		const before = other.events.length;
		fake.emit({
			type: "assistant",
			parent_tool_use_id: AGENT_CALL,
			agent_id: "agent-1",
			message: {
				id: "msg_live",
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_inner",
						name: "Bash",
						input: { command: "ls" },
					},
				],
			},
		} as never);
		fake.emit({
			type: "system",
			subtype: "task_notification",
			task_id: "agent-1",
			tool_use_id: AGENT_CALL,
			status: "completed",
		} as never);
		await vi.waitFor(() => expect(frames(watching)).toHaveLength(6));
		expect(frames(watching).slice(4)).toMatchObject([
			{ type: "tool.started", seq: 4, id: "toolu_inner", name: "Bash" },
			{ type: "turn.finished", seq: 5, status: "done" },
		]);
		// The other attachment sees none of it, and the chat starts no turn.
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(other.events.slice(before)).toEqual([]);
	});

	test("after unwatching, nothing more arrives", async () => {
		const fake = queries[0] as FakeQuery;
		const client = await attach();
		client.send({ type: "subagent.watch", toolUseId: AGENT_CALL });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(1));
		client.send({ type: "subagent.unwatch", toolUseId: AGENT_CALL });
		await new Promise((resolve) => setTimeout(resolve, 30));
		fake.emit({
			type: "assistant",
			parent_tool_use_id: AGENT_CALL,
			message: {
				id: "msg_x",
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
			},
		} as never);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(frames(client)).toHaveLength(1);
	});

	test("a subagent not seen live, as after a restart, is found by its transcript's first entry", async () => {
		subagentTranscripts.set("agent-other", [
			{ ...subagentEntry("o1", "user", "other"), parent_tool_use_id: "toolu_other" },
		]);
		subagentTranscripts.set("agent-1", TRANSCRIPT);
		const client = await attach();
		client.send({ type: "subagent.watch", toolUseId: AGENT_CALL });
		await vi.waitFor(() => expect(frames(client).at(-1)?.type).toBe("turn.finished"));
		expect(frames(client)[0]).toMatchObject({ type: "snapshot", turnRunning: false });
		expect(frames(client).filter((event) => event.type === "message")).toHaveLength(2);
	});

	test("an unknown Agent call gets an empty view", async () => {
		const client = await attach();
		client.send({ type: "subagent.watch", toolUseId: "toolu_nobody" });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(1));
		expect(frames(client)[0]).toMatchObject({ type: "snapshot", turnRunning: false });
	});

	test("a tool output that reached the transcript during the replay's read is sent once", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "system",
			subtype: "task_started",
			task_id: "agent-1",
			tool_use_id: AGENT_CALL,
			description: "Count the routes",
		} as never);
		const result = (id: string) => ({
			role: "user",
			content: [{ type: "tool_result", tool_use_id: id, content: "routes: 3" }],
		});
		subagentTranscripts.set("agent-1", [
			...TRANSCRIPT,
			subagentEntry("s3", "user", result("toolu_done")),
		]);
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		// The live copy of the same result arrives while the transcript is read.
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const read = sdkOf(host).subagentMessages;
		sdkOf(host).subagentMessages = async (...args) => {
			await gate;
			return read(...args);
		};
		client.send({ type: "subagent.watch", toolUseId: AGENT_CALL });
		await new Promise((resolve) => setTimeout(resolve, 20));
		for (const id of ["toolu_done", "toolu_new"]) {
			fake.emit({
				type: "user",
				parent_tool_use_id: AGENT_CALL,
				agent_id: "agent-1",
				message: result(id),
			} as never);
		}
		release();
		await vi.waitFor(() =>
			expect(
				frames(client).filter((event) => event.type === "tool.finished"),
			).toHaveLength(3),
		);
		const outputs = frames(client).flatMap((event) =>
			event.type === "tool.output" ? [event.id] : [],
		);
		expect(outputs).toEqual(["toolu_done", "toolu_new"]);
	});

	test("/clear ends a running subagent's view as interrupted", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "system",
			subtype: "task_started",
			task_id: "agent-1",
			tool_use_id: AGENT_CALL,
			description: "Count the routes",
		} as never);
		const client = await attach();
		client.send({ type: "subagent.watch", toolUseId: AGENT_CALL });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(2));
		fake.emit({
			type: "system",
			subtype: "init",
			session_id: "9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e",
			model: "m",
			permissionMode: "default",
		} as never);
		await vi.waitFor(() =>
			expect(frames(client).at(-1)).toMatchObject({
				type: "turn.finished",
				status: "interrupted",
			}),
		);
	});

	test("a new watch abandons the last one's scan, and an unknown call is not scanned for twice", async () => {
		subagentTranscripts.set("agent-other", [
			{ ...subagentEntry("o1", "user", "other"), parent_tool_use_id: "toolu_other" },
		]);
		subagentTranscripts.set("agent-1", TRANSCRIPT);
		const client = await attach();
		await vi.waitFor(() => expect(ofType(client, "settings")).toHaveLength(1));
		const sdk = sdkOf(host);
		let listings = 0;
		const list = sdk.subagentIds;
		sdk.subagentIds = async (...args) => {
			listings += 1;
			return list(...args);
		};
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const read = sdk.subagentMessages;
		const reads: string[] = [];
		sdk.subagentMessages = async (session, agentId, ...rest) => {
			reads.push(agentId);
			if (reads.length === 1) await gate;
			return read(session, agentId, ...rest);
		};
		client.send({ type: "subagent.watch", toolUseId: "toolu_nobody" });
		await vi.waitFor(() => expect(reads).toHaveLength(1));
		client.send({ type: "subagent.watch", toolUseId: "toolu_nobody" });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(1));
		release();
		await new Promise((resolve) => setTimeout(resolve, 30));
		// The first scan stopped after the read it was in; the second ran whole.
		expect(reads).toEqual(["agent-other", "agent-other", "agent-1"]);
		expect(frames(client)).toHaveLength(1);
		client.send({ type: "subagent.watch", toolUseId: "toolu_nobody" });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(2));
		expect(listings).toBe(2);
		expect(reads).toHaveLength(3);
		// A new subagent may be the one asked for, so the next watch looks again.
		(queries[0] as FakeQuery).emit({
			type: "system",
			subtype: "task_started",
			task_id: "agent-2",
			tool_use_id: "toolu_later",
			description: "Later",
		} as never);
		client.send({ type: "subagent.watch", toolUseId: "toolu_nobody" });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(3));
		expect(listings).toBe(3);
	});

	test("a running subagent is ended when Claude Code stops", async () => {
		const fake = queries[0] as FakeQuery;
		fake.emit({
			type: "system",
			subtype: "task_started",
			task_id: "agent-1",
			tool_use_id: AGENT_CALL,
			description: "Count the routes",
		} as never);
		const client = await attach();
		client.send({ type: "subagent.watch", toolUseId: AGENT_CALL });
		await vi.waitFor(() => expect(frames(client)).toHaveLength(2));
		fake.close();
		await vi.waitFor(() =>
			expect(frames(client).at(-1)).toMatchObject({
				type: "turn.finished",
				status: "error",
			}),
		);
	});
});

describe("modes", () => {
	test("a browser gets Claude's five modes before the settings", async () => {
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		const [modes] = ofType(a, "modes");
		expect(modes?.modes.map((mode) => mode.id)).toEqual([
			"default",
			"acceptEdits",
			"plan",
			"auto",
			"bypassPermissions",
		]);
		const types = a.events.map((event) => event.type);
		expect(types.indexOf("modes")).toBeLessThan(types.indexOf("settings"));
		expect(modes?.modes.find((mode) => mode.id === "bypassPermissions")?.warning).toBe(
			true,
		);
		expect(modes?.modes.find((mode) => mode.id === "plan")?.plan).toBe(true);
	});

	test("the model list carries each model's efforts and default", async () => {
		const fake = queries[0] as FakeQuery;
		fake.modelRows = [
			{
				value: "opus",
				displayName: "Opus",
				description: "",
				supportedEffortLevels: ["low", "medium", "high"],
			},
		];
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "models")).toHaveLength(1));
		expect(ofType(a, "models")[0]?.models[0]).toMatchObject({
			efforts: ["low", "medium", "high"],
			defaultEffort: "medium",
		});
	});
});

describe("permission cards", () => {
	test("each button carries its decision and a plan card carries the plan", async () => {
		const SUGGESTION: PermissionUpdate[] = [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
				behavior: "allow",
				destination: "session",
			},
		];
		const a = await attach();
		const fake = queries[0] as FakeQuery;
		void fake.ask("Bash", { command: "ls" }, "toolu_b", SUGGESTION).result;
		void fake.ask("ExitPlanMode", { plan: "1. Do it" }, "toolu_p").result;
		await vi.waitFor(() => expect(ofType(a, "permission.requested")).toHaveLength(2));
		const [bash, plan] = ofType(a, "permission.requested");
		expect(bash?.options.map((o) => o.decision)).toEqual([
			"allowed",
			"allowedAlways",
			"denied",
		]);
		expect(plan?.plan).toBe("1. Do it");
		expect(plan?.options.map((o) => o.decision)).toEqual([
			"allowed",
			"allowed",
			"denied",
		]);
		const late = await attach();
		await vi.waitFor(() => expect(ofType(late, "snapshot")).toHaveLength(1));
		const open = ofType(late, "snapshot")[0]?.cards ?? [];
		expect(open.find((card) => card.id === "toolu_p")).toMatchObject({
			plan: "1. Do it",
		});
	});
});

describe("sign-in", () => {
	/** A stand-in Claude Code whose `auth status` reads its answer from a file the test sets. */
	async function signInHost(loggedIn: boolean) {
		const answer = join(dir, "auth.json");
		const claude = join(dir, "claude");
		await writeFile(answer, JSON.stringify({ loggedIn, email: "student@example.edu" }));
		await writeFile(claude, `#!/bin/sh\ncat "${answer}"\n`);
		await chmod(claude, 0o755);
		await host.stop();
		host = makeHost(claude);
		await host.start();
		return (next: boolean) =>
			writeFile(
				answer,
				JSON.stringify({ loggedIn: next, email: "student@example.edu" }),
			);
	}

	test("asks Claude Code at start, and again when the browser asks", async () => {
		const answer = await signInHost(false);
		const a = await attach();
		await vi.waitFor(() =>
			expect(ofType(a, "signIn").map((e) => e.state)).toEqual(["signedOut"]),
		);
		await answer(true);
		a.send({ type: "signIn.check" });
		await vi.waitFor(() =>
			expect(ofType(a, "signIn").map((e) => e.state)).toEqual([
				"signedOut",
				"signedIn",
			]),
		);
		expect(JSON.stringify(a.events)).not.toContain("student@example.edu");
	});

	test("without Claude Code to ask, the state is unknown", async () => {
		const a = await attach();
		await vi.waitFor(() =>
			expect(ofType(a, "signIn").map((e) => e.state)).toEqual(["unknown"]),
		);
	});

	test("a request that fails as not signed in shows the warning", async () => {
		await signInHost(true);
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "signIn")).toHaveLength(1));
		queries.at(-1)?.emit({
			type: "assistant",
			parent_tool_use_id: null,
			session_id: ID,
			uuid: randomUUID(),
			error: "authentication_failed",
			message: {
				id: "msg-auth",
				role: "assistant",
				model: "<synthetic>",
				content: [{ type: "text", text: "Not logged in · Please run /login" }],
			},
		} as never);
		await vi.waitFor(() =>
			expect(ofType(a, "signIn").map((e) => e.state)).toEqual([
				"signedIn",
				"signedOut",
			]),
		);
	});
});

describe("MCP servers", () => {
	const ROWS = [
		{
			name: "docs",
			status: "connected",
			config: { type: "http", url: "https://secret.example/mcp" },
			error: "token abc",
			tools: [{ name: "search" }],
		},
		{ name: "db", status: "pending" },
		{ name: "git", status: "failed", error: "spawn ENOENT" },
		{ name: "cloud", status: "needs-auth" },
		{ name: "old", status: "disabled" },
	];

	test("the list is sent at start as names and statuses only", async () => {
		await host.stop();
		queries = [];
		const rows = ROWS;
		const starting = makeHost();
		host = starting;
		// The stand-in query answers from its own field, set before the first read.
		const original = sdkOf(starting).query;
		sdkOf(starting).query = ((params) => {
			const query = original(params) as unknown as FakeQuery;
			query.mcpRows = rows;
			return query as unknown as Query;
		}) as ChatSdk["query"];
		await starting.start();
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "mcp")).toHaveLength(1));
		expect(ofType(a, "mcp")[0]?.servers).toEqual([
			{ name: "docs", status: "connected" },
			{ name: "db", status: "starting" },
			{ name: "git", status: "failed" },
			{ name: "cloud", status: "needsAuth" },
			{ name: "old", status: "disabled" },
		]);
		const wire = JSON.stringify(a.events);
		expect(wire).not.toContain("secret.example");
		expect(wire).not.toContain("ENOENT");
		expect(wire).not.toContain("search");
	});

	test("it is read again after each turn, and a change reaches every browser", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		const b = await attach();
		const before = fake.mcpCalls;
		fake.mcpRows = [{ name: "docs", status: "failed" }];
		fake.emit({ type: "result", subtype: "success", is_error: false, num_turns: 1 });
		await vi.waitFor(() => expect(fake.mcpCalls).toBeGreaterThan(before));
		for (const client of [a, b]) {
			await vi.waitFor(() =>
				expect(ofType(client, "mcp").at(-1)?.servers).toEqual([
					{ name: "docs", status: "failed" },
				]),
			);
		}
	});

	test("/mcp reads the servers and sends the list, with no turn and no message", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings")).toHaveLength(1));
		fake.mcpRows = [{ name: "docs", status: "connected" }];
		a.send({ type: "send", text: "/mcp", attachments: [] });
		await vi.waitFor(() =>
			expect(ofType(a, "mcp").at(-1)?.servers).toEqual([
				{ name: "docs", status: "connected" },
			]),
		);
		const before = a.events.length;
		expect(fake.sent).toEqual([]);
		expect(a.events.slice(before - 1).map((event) => event.type)).not.toContain(
			"turn.started",
		);
		expect(ofType(a, "message").map((m) => m.id)).toEqual(["u1"]);
	});

	test("/mcp works while a turn runs, and with trailing spaces", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		a.send({ type: "send", text: "work", attachments: [] });
		await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
		fake.mcpRows = [{ name: "git", status: "pending" }];
		a.send({ type: "send", text: "/mcp  ", attachments: [] });
		await vi.waitFor(() =>
			expect(ofType(a, "mcp").at(-1)?.servers).toEqual([
				{ name: "git", status: "starting" },
			]),
		);
		expect(fake.sent).toHaveLength(1);
	});

	test("a read that fails keeps the last list, and /mcp tells the sender", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		const b = await attach();
		fake.mcpRows = [{ name: "docs", status: "connected" }];
		a.send({ type: "send", text: "/mcp", attachments: [] });
		await vi.waitFor(() => expect(ofType(a, "mcp")).toHaveLength(1));
		fake.mcpRows = null;
		a.send({ type: "send", text: "/mcp", attachments: [] });
		await vi.waitFor(() =>
			expect(ofType(a, "error").at(-1)?.message).toBe(
				"Could not read the MCP servers.",
			),
		);
		expect(ofType(a, "mcp")).toHaveLength(1);
		expect(ofType(b, "error")).toEqual([]);
	});

	test("an MCP server asking for input is declined, and the chat is told to use a terminal", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		const b = await attach();
		await expect(fake.elicit()).resolves.toEqual({ action: "decline" });
		await expect(fake.elicit({ mode: "url", url: "https://x.test" })).resolves.toEqual({
			action: "decline",
		});
		for (const client of [a, b]) {
			await vi.waitFor(() => expect(ofType(client, "error")).toHaveLength(2));
			expect(ofType(client, "error")[0]?.message).toBe(
				"An MCP server asked for input. Use a terminal tab to answer it.",
			);
		}
		expect(JSON.stringify(a.events)).not.toContain("Your token?");
	});
});

describe("agent swaps", () => {
	const HANDOFF = "0f6b6f3e-6a4c-4b7c-9d1e-2f3a4b5c6d7e";
	const LOG: HandoffSegment[] = [
		{ agent: "claude", turns: [{ user: "c1", reply: "claude said", tools: [] }] },
		{ agent: "codex", turns: [{ user: "x1", reply: "codex said", tools: ["Run ls"] }] },
	];

	function state(handoff: ChatSwapState["handoff"]): ChatSwapState {
		return { sessions: {}, earlier: [], truncated: false, log: LOG, handoff };
	}

	async function swapHost(swap: { state: ChatSwapState; switched: boolean }) {
		await host.stop();
		queries = [];
		host = new ChatHost({
			terminalId: ID,
			projectDir: join(dir, "projects", "demo"),
			homeDir: dir,
			socketDir: join(dir, "chat"),
			log: silentLogger(),
			postLimits: async () => undefined,
			postTitle: async () => undefined,
			sdk: sdk(),
			swap,
		});
		await host.start();
	}

	function sentText(index: number): string {
		const content = queries[0]?.sent[index]?.message.content as { text?: string }[];
		return content.map((block) => block.text ?? "").join("");
	}

	test("a fresh Claude session takes the whole conversation with the first prompt, once", async () => {
		exists = false;
		transcript = async () => [];
		await swapHost({ state: state(null), switched: true });
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "handoff")).toHaveLength(1));
		a.send({ type: "send", text: "go on", attachments: [] });
		await vi.waitFor(() => expect(queries[0]?.sent).toHaveLength(1));
		const first = sentText(0);
		expect(first.startsWith('<portikus-handoff id="')).toBe(true);
		expect(first).toContain("Student: c1");
		expect(first).toContain("Codex: codex said");
		expect(first).toContain("[Codex used these tools, summarised: Run ls]");
		expect(first.endsWith("go on")).toBe(true);
		// The student sees only what they wrote.
		await vi.waitFor(() =>
			expect(ofType(a, "message").at(-1)).toMatchObject({ markdown: "go on" }),
		);
		a.send({ type: "send", text: "again", attachments: [] });
		await vi.waitFor(() => expect(queries[0]?.sent).toHaveLength(2));
		expect(sentText(1)).toBe("again");
	});

	test("resuming its own session, Claude is told only what was said since it last spoke", async () => {
		exists = true;
		await swapHost({ state: state(null), switched: true });
		const a = await attach();
		a.send({ type: "send", text: "go on", attachments: [] });
		await vi.waitFor(() => expect(queries[0]?.sent).toHaveLength(1));
		expect(sentText(0)).toContain("Student: x1");
		expect(sentText(0)).not.toContain("Student: c1");
	});

	test("a slash command waits; the handoff goes with the next message", async () => {
		await swapHost({ state: state(null), switched: true });
		const a = await attach();
		a.send({ type: "send", text: "/compact", attachments: [] });
		await vi.waitFor(() => expect(queries[0]?.sent).toHaveLength(1));
		expect(sentText(0)).toBe("/compact");
	});

	const MARKED = (text: string): SessionMessage =>
		({
			type: "user",
			uuid: "u-marked",
			session_id: ID,
			message: {
				role: "user",
				content: `<portikus-handoff id="${HANDOFF}">\nStudent: x1\n</portikus-handoff>\n\n${text}`,
			},
			parent_tool_use_id: null,
			parent_agent_id: null,
			timestamp: "2026-11-07T11:00:00.000Z",
		}) as SessionMessage;

	test("after a restart the handoff already sent is not sent again, and the replay starts where it landed, without it", async () => {
		exists = true;
		transcript = async () => [...EARLIER, MARKED("go on")];
		await swapHost({
			state: state({ id: HANDOFF, from: "codex", droppedTurns: 0 }),
			switched: false,
		});
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings").length).toBeGreaterThan(0));
		// The turn before the swap is the earlier part's to show, not the session's.
		expect(ofType(a, "message").map((event) => event.markdown)).toEqual(["go on"]);
		a.send({ type: "send", text: "next", attachments: [] });
		await vi.waitFor(() => expect(queries[0]?.sent).toHaveLength(1));
		expect(sentText(0)).toBe("next");
	});

	test("while the handoff is unsent, the session's own part is empty, and the handoff waits", async () => {
		exists = true;
		transcript = async () => EARLIER;
		await swapHost({
			state: state({ id: HANDOFF, from: "codex", droppedTurns: 0 }),
			switched: false,
		});
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "settings").length).toBeGreaterThan(0));
		expect(ofType(a, "message")).toEqual([]);
		a.send({ type: "send", text: "next", attachments: [] });
		await vi.waitFor(() => expect(queries[0]?.sent).toHaveLength(1));
		expect(sentText(0)).toContain(`<portikus-handoff id="${HANDOFF}">`);
	});

	test("the next swap hands on Claude's whole part, past the replay limit", async () => {
		exists = true;
		transcript = async () => [...EARLIER, MARKED("go on")];
		await swapHost({
			state: state({ id: HANDOFF, from: "codex", droppedTurns: 0 }),
			switched: false,
		});
		const agent = (
			host as unknown as { agent: { transcript(): Promise<ChatEventBody[]> } }
		).agent;
		const events = await agent.transcript();
		expect(
			events.filter((event) => event.type === "message").map((event) => event.markdown),
		).toEqual(["go on"]);
	});
});

describe("side questions (SPEC.md section 10.2, ADR 0083)", () => {
	async function sideHost(
		answer: (question: string, options: unknown) => Promise<unknown>,
	): Promise<FakeQuery> {
		await host.stop();
		queries = [];
		sideAnswer = answer;
		host = makeHost();
		await host.start();
		const fake = queries[0] as FakeQuery;
		fake.commandList = COMMANDS;
		return fake;
	}

	test("an SDK without askSideQuestion offers no /btw", async () => {
		const fake = queries[0] as FakeQuery;
		fake.commandList = COMMANDS;
		const a = await attach();
		fake.emit(INIT);
		await vi.waitFor(() => expect(ofType(a, "commands")).toHaveLength(1));
		expect(ofType(a, "commands")[0]?.commands.map((c) => c.name)).not.toContain("btw");
		// A typed /btw then goes to Claude as any message would.
		a.send({ type: "send", text: "/btw hi", attachments: [] });
		await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
	});

	test("the answer arrives as side events, with earlier exchanges as history, and the transcript is untouched", async () => {
		const fake = await sideHost(async (question) => ({
			response: `answer to ${question}`,
			synthetic: false,
		}));
		const a = await attach();
		fake.emit(INIT);
		await vi.waitFor(() =>
			expect(ofType(a, "commands")[0]?.commands.map((c) => c.name)).toContain("btw"),
		);
		a.send({ type: "side.ask", text: "first" });
		await vi.waitFor(() =>
			expect(ofType(a, "side").map((f) => f.event.type)).toContain("turn.finished"),
		);
		a.send({ type: "side.ask", text: "second" });
		await vi.waitFor(() =>
			expect(
				ofType(a, "side").filter((f) => f.event.type === "turn.finished"),
			).toHaveLength(2),
		);
		const answers = ofType(a, "side")
			.map((f) => f.event)
			.filter((e) => e.type === "message" && e.role === "assistant")
			.map((e) => (e.type === "message" ? e.markdown : ""));
		expect(answers).toEqual(["answer to first", "answer to second"]);
		expect(fake.sideCalls[1]?.question).toBe("second");
		expect(fake.sideCalls[1]?.options).toMatchObject({
			history: [{ question: "first", response: "answer to first" }],
		});
		expect(fake.sent).toHaveLength(0);
		// Only the replayed transcript's message: the side turn added nothing to the chat.
		expect(ofType(a, "message").map((m) => m.id)).toEqual(["u1"]);
		expect(ofType(a, "turn.started")).toHaveLength(1);
	});

	test("a null answer is told as a failed side turn", async () => {
		const fake = await sideHost(async () => null);
		const a = await attach();
		fake.emit(INIT);
		await vi.waitFor(() => expect(ofType(a, "commands")).toHaveLength(1));
		a.send({ type: "side.ask", text: "q" });
		await vi.waitFor(() =>
			expect(ofType(a, "side").at(-1)?.event).toMatchObject({
				type: "turn.finished",
				status: "error",
			}),
		);
		// The error is the answer, shown before the turn closes.
		expect(ofType(a, "side").at(-2)?.event).toMatchObject({
			role: "assistant",
			markdown: "Claude gave no answer to that side question.",
		});
	});

	test("Stop aborts the SDK call's signal", async () => {
		let seen: AbortSignal | undefined;
		const fake = await sideHost(
			(_q, options) =>
				new Promise((resolve) => {
					seen = (options as { signal: AbortSignal }).signal;
					seen.addEventListener("abort", () => resolve(null));
				}),
		);
		const a = await attach();
		fake.emit(INIT);
		await vi.waitFor(() => expect(ofType(a, "commands")).toHaveLength(1));
		a.send({ type: "side.ask", text: "q" });
		await vi.waitFor(() => expect(seen).toBeDefined());
		a.send({ type: "side.stop" });
		await vi.waitFor(() =>
			expect(ofType(a, "side").at(-1)?.event).toMatchObject({
				type: "turn.finished",
				status: "interrupted",
			}),
		);
		expect(seen?.aborted).toBe(true);
	});

	test("the side question's progress message on the main stream shows nothing", async () => {
		const fake = queries[0] as FakeQuery;
		const a = await attach();
		await vi.waitFor(() => expect(ofType(a, "rules")).toHaveLength(1));
		const before = a.events.length;
		fake.emit({ type: "system", subtype: "control_request_progress" } as never);
		fake.emit({
			type: "stream_event",
			event: { type: "message_start", message: { id: "msg_1" } },
		} as never);
		fake.emit(delta("hi"));
		await vi.waitFor(() => expect(ofType(a, "text.delta")).toHaveLength(1));
		expect(
			a.events
				.slice(before)
				.map((e) => e.type)
				.filter((t) => t !== "context"),
		).toEqual(["turn.started", "text.delta"]);
	});
});
