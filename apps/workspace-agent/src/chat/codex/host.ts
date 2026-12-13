import type { Socket } from "node:net";
import {
	type ChatAttachment,
	type ChatModelInfo,
	CODEX_DEFAULT_MODE,
	isShellCommand,
	MAX_CHAT_MODELS,
	type SideExchange,
	shellCommandText,
} from "@portikus/contracts";
import type { Logger } from "@portikus/observability";
import type {
	ChatAgent,
	ChatEventBody,
	ChatRenameResult,
	ChatSettingsChange,
	ChatSink,
	ContextFigures,
	SideEventBody,
} from "../agent.js";
import { ChatCore, type ChatCoreOptions } from "../core.js";
import type { Handoff } from "../handoff.js";
import { chatSessionWriter, readSavedFigures } from "../session-record.js";
import { SHELL_RUNNING_MESSAGE, shellRefusal } from "../shell-command.js";
import { ChatTitle } from "../titles.js";
import {
	AppServerClient,
	type AppServerProcess,
	type AppServerClient as Client,
	spawnAppServer,
} from "./app-server.js";
import { codexCache } from "./cache.js";
import { codexCommands, slashCommand, startsTurn } from "./commands.js";
import { CodexContextWindows } from "./context-window.js";
import { CodexHandoff, codexTranscript } from "./handoff.js";
import { recentTurns, replayTurns, userShell } from "./history.js";
import { CodexItemMapper } from "./mapper.js";
import { CodexMcp } from "./mcp.js";
import { CODEX_MODES, DEFAULT_WORKSPACE_SANDBOX, type SandboxPolicy } from "./modes.js";
import {
	DeltaNotification,
	ErrorNotification,
	ItemBase,
	ItemNotification,
	ModelList,
	NameNotification,
	PlanNotification,
	parsed,
	SkillsList,
	TextItem,
	ThreadResult,
	TokenUsageNotification,
} from "./protocol.js";
import { CodexRequests, type PostedState } from "./requests.js";
import {
	changedSettings,
	modelInfos,
	type Settings,
	threadParams,
} from "./settings.js";
import { CodexShell } from "./shell.js";
import { CodexSide } from "./side.js";
import { codexSignInUpdate, readCodexSignIn } from "./sign-in.js";
import { CodexSubagents } from "./subagents.js";
import { BUSY_MESSAGE, CodexTurns, SIGN_IN_MESSAGE } from "./turns.js";

export type { PostedState };

/** The shared, unmodified Codex CLI (SPEC.md §10.1). */
const CODEX_COMMAND = "codex";

export { SIGN_IN_MESSAGE };

const STOPPED_MESSAGE = "Codex stopped. Send a message to resume.";
const START_FAILED_MESSAGE = "Codex could not start. Send a message to try again.";

export interface CodexHostOptions {
	terminalId: string;
	/**
	 * The Codex thread this tab runs, as `recordChatSession` resolved it; the
	 * terminal id itself means none yet (SPEC.md §10.8).
	 */
	sessionId?: string;
	projectDir: string;
	homeDir: string;
	socketDir: string;
	log: Logger;
	/** Posts the conversation title to the loopback receiver (ADR 0074). */
	postTitle: (title: string | null) => Promise<void>;
	/** Posts the tab's state to the loopback receiver (SPEC.md §10.8). */
	postState: (state: PostedState) => Promise<void>;
	/** For tests only: a stand-in for the app-server process. */
	spawn?: (cwd: string) => AppServerProcess;
	swap?: ChatCoreOptions["swap"];
}

/** A chat tab's host running Codex through `codex app-server` (SPEC.md §10.8). */
export class CodexChatHost extends ChatCore {
	constructor(options: CodexHostOptions) {
		super(options, new CodexAgent(options), "codex");
	}
}

/** The Codex driver behind the chat core: app-server in, chat events out. */
export class CodexAgent implements ChatAgent {
	private sink!: ChatSink;
	private client: Client | null = null;
	private starting: Promise<void> | null = null;
	private stopping = false;
	private threadId: string | null = null;
	private threadName: string | null = null;
	private mapper = new CodexItemMapper();
	private readonly turns: CodexTurns;
	private readonly subagents: CodexSubagents;
	private readonly requests: CodexRequests;
	private readonly mcp: CodexMcp;
	private readonly shell: CodexShell;
	private readonly side: CodexSide;
	private readonly title: ChatTitle;
	private models: ChatModelInfo[] = [];
	private settings: Settings = { model: "", effort: "", mode: CODEX_DEFAULT_MODE };
	private workspace: SandboxPolicy = DEFAULT_WORKSPACE_SANDBOX;
	private context: ContextFigures | null = null;
	/** True once Codex has reported usage for this conversation. */
	private usageReported = false;
	private readonly windows: CodexContextWindows;
	private readonly handoff = new CodexHandoff(() => ({
		client: this.client,
		threadId: this.threadId,
	}));
	private skills: SkillsList | null = null;
	private readonly recordSession: (sessionId: string) => Promise<void>;
	constructor(private readonly options: CodexHostOptions) {
		this.recordSession = chatSessionWriter(options.homeDir, options.terminalId);
		this.requests = new CodexRequests({
			sink: () => this.sink,
			mapperOf: (threadId) => this.mapperOf(threadId),
			isSide: (threadId) => this.side.owns(threadId),
			deliver: (message, steerable) => this.turns.deliver(message, steerable),
			send: (message) => this.turns.startOrQueue(message),
			setMode: (mode) => {
				this.settings.mode = mode;
				this.broadcastSettings();
			},
			postState: (state) => options.postState(state),
		});
		this.mcp = new CodexMcp(
			() => this.sink,
			() => this.threadId,
		);
		this.shell = new CodexShell(() => this.sink);
		this.turns = new CodexTurns({
			homeDir: options.homeDir,
			projectDir: options.projectDir,
			sink: () => this.sink,
			ready: () => this.ready(),
			client: () => this.client,
			threadId: () => this.threadId,
			settings: () => this.settings,
			workspace: () => this.workspace,
			shell: this.shell,
			requests: this.requests,
		});
		this.side = new CodexSide({
			projectDir: options.projectDir,
			client: () => this.ready(),
			mainThread: () => this.threadId,
			model: () => ({ model: this.settings.model, effort: this.settings.effort }),
		});
		this.subagents = new CodexSubagents({
			terminalId: options.terminalId,
			turns: (threadId) =>
				recentTurns(this.client, threadId).then((page) => page.turns),
		});
		this.title = new ChatTitle(
			{
				sessionTitle: async () => this.threadName,
				renameSession: async (_thread, name) => {
					const client = await this.ready();
					await client.request("thread/name/set", { threadId: this.threadId, name });
					this.threadName = name;
				},
			},
			options.projectDir,
			options.postTitle,
		);
		this.windows = new CodexContextWindows(options.homeDir);
		this.threadId =
			options.sessionId && options.sessionId !== options.terminalId
				? options.sessionId
				: null;
	}

	async start(sink: ChatSink): Promise<void> {
		this.sink = sink;
		// A restarted or resumed chat shows its saved size and cache until the next
		// turn (SPEC.md §10.8); a swap has already dropped the other agent's.
		const saved = await readSavedFigures(this.options.homeDir, this.options.terminalId);
		if (saved) {
			this.context = saved;
			this.usageReported = saved.usedTokens > 0;
		}
		this.sink.modes(CODEX_MODES);
		this.publishCommands();
		// The socket opens either way; a send tries again and tells the student why it failed.
		await this.ready().catch(() =>
			this.options.log.warn("codex app-server did not start"),
		);
	}

	async stop(): Promise<void> {
		this.stopping = true;
		const client = this.client;
		// Cleared first, so the exit it causes is not taken for a crash.
		this.client = null;
		client?.stop();
	}

	/** The app-server, started and on its thread; a stopped one is started again. */
	private async ready(): Promise<Client> {
		if (this.stopping) throw new Error(STOPPED_MESSAGE);
		// A client still in its handshake has no thread yet, so a send waits for it.
		if (this.starting || !this.client?.running) {
			this.starting ??= this.boot().finally(() => {
				this.starting = null;
			});
			await this.starting.catch(() => {
				throw new Error(START_FAILED_MESSAGE);
			});
		}
		if (!this.client || this.stopping) throw new Error(STOPPED_MESSAGE);
		return this.client;
	}

	private async boot(): Promise<void> {
		const { projectDir } = this.options;
		const child = (this.options.spawn ?? ((cwd) => spawnAppServer(CODEX_COMMAND, cwd)))(
			projectDir,
		);
		const client: Client = new AppServerClient(child, {
			notification: (method, params) => {
				if (client === this.client) this.onNotification(method, params);
			},
			request: (id, method, params) => {
				if (client === this.client) this.requests.onRequest(client, id, method, params);
			},
			exit: () => {
				if (client === this.client) this.onExit();
			},
		});
		this.client = client;
		try {
			await this.handshake(client);
		} catch (error) {
			// A half-started app-server is ended quietly; the caller reports the failure.
			this.client = null;
			client.stop();
			throw error;
		}
	}

	private async handshake(client: Client): Promise<void> {
		const init = (await client.request("initialize", {
			clientInfo: { name: "portikus", title: "Portikus", version: "0" },
			// Plan mode and questions sit behind Codex's experimental API.
			capabilities: { experimentalApi: true },
		})) as { userAgent?: unknown } | null;
		client.notify("initialized");
		const version = /\/(\d+\.\d+\.\d+)/.exec(String(init?.userAgent ?? ""))?.[1];
		this.options.log.info({ codex: version ?? "unknown" }, "codex app-server started");
		await this.openThread(client);
		await this.readModels(client);
		this.broadcastSettings();
		if (!this.context) await this.sendStartingContext();
		void this.readSkills(client, false);
		void this.mcp.read(client);
		void this.checkSignIn();
	}

	/** A send never waits on it; an app-server that cannot start gives unknown. */
	async checkSignIn(): Promise<void> {
		const client = await this.ready().catch(() => null);
		this.sink.signIn(client ? await readCodexSignIn(client) : "unknown");
	}

	/** Resume the tab's thread, or start one when it has none Codex can find. */
	private async openThread(client: Client): Promise<void> {
		const common = threadParams(this.options.projectDir, this.settings, this.workspace);
		let result: ThreadResult | null = null;
		if (this.threadId) {
			result = parsed(
				ThreadResult,
				await client
					.request("thread/resume", {
						threadId: this.threadId,
						...common,
						excludeTurns: true,
					})
					.catch(() => null),
			);
			if (result) this.options.log.info("codex thread resumed");
		}
		this.handoff.fresh = !result;
		if (!result) {
			result = parsed(ThreadResult, await client.request("thread/start", common));
			if (!result) throw new Error("Codex did not start a conversation.");
			this.options.log.info("codex thread started");
		}
		this.adoptThread(result);
		await this.handoff.inject();
	}

	private adoptThread(result: ThreadResult): void {
		const id = result.thread.id;
		if (id !== this.threadId) {
			this.threadId = id;
			this.recordSession(id).catch(() =>
				this.options.log.warn("could not record the chat's codex thread"),
			);
		}
		this.threadName = result.thread.name ?? null;
		this.settings.model ||= result.model;
		this.settings.effort ||= result.reasoningEffort ?? "";
		const sandbox = result.sandbox as { type?: unknown } | undefined;
		if (sandbox?.type === "workspaceWrite") this.workspace = sandbox as SandboxPolicy;
		void this.title.refresh(id);
	}

	private async readModels(client: Client): Promise<void> {
		let list: ModelList | null = null;
		try {
			list = parsed(
				ModelList,
				await client.request("model/list", { limit: MAX_CHAT_MODELS }),
			);
		} catch {
			// The picker keeps the model the thread runs.
		}
		if (!list) return;
		this.models = modelInfos(list);
		if (!this.settings.effort) {
			this.settings.effort =
				this.models.find((row) => row.value === this.settings.model)?.defaultEffort ??
				"medium";
		}
		this.sink.models(this.models);
	}

	/** The student's skills, as `$name` commands; read again when Codex says they changed. */
	private async readSkills(client: Client, forceReload: boolean): Promise<void> {
		try {
			this.skills = parsed(
				SkillsList,
				await client.request("skills/list", {
					cwds: [this.options.projectDir],
					forceReload,
				}),
			);
			this.publishCommands();
		} catch {
			// The fixed commands stay on offer.
		}
	}

	private publishCommands(): void {
		this.sink.commands(codexCommands(this.skills));
	}

	private onExit(): void {
		this.client = null;
		this.options.log.info("codex app-server ended");
		this.side.stopped();
		this.endConversationState("error");
		if (!this.stopping) this.sink.emit({ type: "error", message: STOPPED_MESSAGE });
	}

	/** Close the cards and subagents of a conversation that is over or replaced. */
	private endConversationState(subagents: "error" | "interrupted"): void {
		this.requests.end();
		this.subagents.ended(subagents);
		this.shell.end();
		if (this.turns.running) this.turns.finish("error", null);
	}

	private onNotification(method: string, params: unknown): void {
		switch (method) {
			case "skills/changed":
				if (this.client) void this.readSkills(this.client, true);
				return;
			case "mcpServer/startupStatus/updated":
				this.mcp.changed(params);
				return;
			case "serverRequest/resolved":
				this.requests.resolved(params);
				return;
			case "thread/started":
				// A subagent a side fork spawns is a side thread too (SPEC.md §10.2).
				this.side.threadStarted(params);
				return;
			case "account/updated": {
				const state = codexSignInUpdate(params);
				if (state) this.sink.signIn(state);
				return;
			}
		}
		const threadId = (params as { threadId?: unknown } | null)?.threadId;
		if (typeof threadId !== "string") return;
		// Subagents' and side forks' events share the stream, tagged with their own thread ids.
		if (threadId === this.threadId) this.onThreadEvent(method, params);
		else if (this.side.owns(threadId)) this.side.notification(threadId, method, params);
		else this.subagents.notification(threadId, method, params);
	}

	private onThreadEvent(method: string, params: unknown): void {
		switch (method) {
			case "turn/started":
				this.turns.started(params);
				return;
			case "turn/completed":
				this.turns.completed(params);
				return;
			case "item/started":
			case "item/completed":
				this.itemEvent(method, params);
				return;
			case "item/agentMessage/delta": {
				const delta = parsed(DeltaNotification, params);
				if (delta)
					for (const event of this.mapper.delta(delta.itemId, delta.delta))
						this.sink.emit(event);
				return;
			}
			case "turn/plan/updated": {
				const update = parsed(PlanNotification, params);
				if (update) {
					for (const event of this.mapper.planSteps(update.turnId, update.plan))
						this.sink.emit(event);
				}
				return;
			}
			case "thread/tokenUsage/updated": {
				const usage = parsed(TokenUsageNotification, params)?.tokenUsage;
				if (!usage) return;
				const window = usage.modelContextWindow;
				const windowTokens = window && window > 0 ? Math.round(window) : null;
				this.windows.remember(this.settings.model, windowTokens);
				this.usageReported = true;
				this.context = {
					usedTokens: Math.max(0, Math.round(usage.last.totalTokens)),
					windowTokens,
					cache: codexCache(this.settings.model, Date.now()),
					...(this.settings.model ? { model: this.settings.model } : {}),
				};
				this.sink.context(this.context, true);
				return;
			}
			case "thread/name/updated": {
				const update = parsed(NameNotification, params);
				if (!update) return;
				this.threadName = update.threadName ?? null;
				void this.title.refresh(update.threadId);
				return;
			}
			case "error": {
				const error = parsed(ErrorNotification, params);
				if (!error || error.willRetry) return;
				this.turns.errored(error.error);
			}
		}
	}

	private itemEvent(method: string, params: unknown): void {
		const item = parsed(ItemNotification, params)?.item;
		const base = parsed(ItemBase, item);
		if (!base) return;
		const shell = userShell(item);
		if (shell) {
			if (method === "item/completed") this.shell.completedItem(shell);
			return;
		}
		// The student's own message was shown when it was sent.
		if (base.type === "userMessage") return;
		if (base.type === "contextCompaction" && method === "item/completed") {
			this.sink.compacted();
		}
		if (method === "item/started") {
			for (const event of this.mapper.started(item)) this.sink.emit(event);
			return;
		}
		if (base.type === "plan") {
			const text = parsed(TextItem, item)?.text;
			if (text) this.turns.planReady({ id: base.id, text });
		}
		for (const event of this.mapper.completed(item)) this.sink.emit(event);
	}

	/** The item mapper of the thread a request is about. */
	private mapperOf(threadId: string): CodexItemMapper {
		return threadId === this.threadId ? this.mapper : this.subagents.mapper(threadId);
	}

	async history(_turnRunning: boolean): ReturnType<ChatAgent["history"]> {
		// An app-server that stopped is started again, so an attach still shows the conversation.
		await this.ready().catch(() => null);
		if (!this.threadId || !this.client) {
			return { events: [], truncated: false, context: this.context };
		}
		try {
			const { turns, truncated } = await recentTurns(this.client, this.threadId);
			return { events: replayTurns(turns), truncated, context: this.context };
		} catch {
			this.options.log.warn("could not read the chat history");
			return { events: [], truncated: false, context: this.context };
		}
	}

	inProgress(): ChatEventBody[] {
		return this.shell.inProgress();
	}

	adoptHandoff(handoff: Handoff): Promise<number> {
		return this.handoff.adopt(handoff, this.context?.windowTokens ?? null);
	}

	async transcript(): Promise<ChatEventBody[]> {
		const client = await this.ready();
		return this.threadId ? codexTranscript(client, this.threadId) : [];
	}

	rename(title: string): Promise<ChatRenameResult> {
		return this.title.answerRename(this.threadId ?? this.options.terminalId, title);
	}

	/** A subagent is its child thread, watched by that thread's id. */
	watchSubagent(socket: Socket, threadId: string): Promise<void> {
		return this.subagents.watch(socket, threadId);
	}

	unwatchSubagent(socket: Socket, threadId: string): void {
		this.subagents.unwatch(socket, threadId);
	}

	/** A side question, answered in a read-only fork of the main thread (SPEC.md §10.2). */
	askSide(
		text: string,
		earlier: SideExchange[],
		emit: (event: SideEventBody) => void,
		signal: AbortSignal,
	): Promise<void> {
		return this.side.ask(text, earlier, emit, signal);
	}

	endSide(): Promise<void> {
		return this.side.end();
	}

	/** Codex keeps its "for this chat" grants itself; there are no rules to revoke. */
	async revokeRule(_rule: string): Promise<void> {}

	interrupt(): Promise<void> {
		return this.turns.interrupt();
	}

	runsLocally(text: string, attachments: ChatAttachment[]): boolean {
		const command = attachments.length === 0 ? slashCommand(text) : null;
		return command !== null && !startsTurn(command);
	}

	async send(text: string, attachments: ChatAttachment[]): Promise<void> {
		if (this.shell.running) throw new Error(SHELL_RUNNING_MESSAGE);
		if (isShellCommand(text)) return this.runShell(shellCommandText(text), attachments);
		const command = attachments.length === 0 ? slashCommand(text) : null;
		if (command) return this.runCommand(command, text);
		return this.turns.startOrQueue(text, attachments);
	}

	/** Run a `!` command with Codex's own shell command, outside the model (ADR 0073). */
	private async runShell(
		command: string,
		attachments: ChatAttachment[],
	): Promise<void> {
		const busy = this.turns.busy;
		const refused = shellRefusal("Codex", command, attachments.length, busy);
		if (refused) throw new Error(refused);
		this.turns.clearPendingStop();
		await this.shell.run(
			() => this.ready(),
			() => this.threadId,
			command,
		);
	}

	/** A slash command from the fixed list in commands.ts. */
	private async runCommand(
		command: { name: string; rest: string },
		typed: string,
	): Promise<void> {
		if (startsTurn(command)) return this.runTurnCommand(command, typed);
		const { name, rest } = command;
		switch (name) {
			case "model":
				if (!rest) throw new Error("Choose a model with the Model picker.");
				return this.set({ model: rest });
			case "effort":
				if (!rest) throw new Error("Choose an effort with the Effort picker.");
				return this.set({ effort: rest });
			case "permissions": {
				const mode = CODEX_MODES.find(
					(each) =>
						each.id.toLowerCase() === rest.toLowerCase() ||
						each.label.toLowerCase() === rest.toLowerCase(),
				);
				if (!mode) throw new Error("Choose a mode with the Permissions picker.");
				return this.set({ mode: mode.id });
			}
			case "plan":
				return this.set({ mode: "plan" });
			case "rename": {
				if (!rest) throw new Error("Type the new title after /rename.");
				const result = await this.rename(rest);
				if (!result.ok)
					throw new Error(result.message ?? "The chat could not be renamed.");
				return;
			}
			case "mcp":
				return this.mcp.read(await this.ready());
			case "new":
			case "clear": {
				if (this.turns.running) throw new Error(BUSY_MESSAGE);
				return this.newConversation(await this.ready());
			}
		}
	}

	/** /compact, /review, or /plan with a prompt. */
	private async runTurnCommand(
		{ name, rest }: { name: string; rest: string },
		typed: string,
	): Promise<void> {
		if (name === "plan") {
			await this.set({ mode: "plan" });
			return this.send(rest, []);
		}
		if (this.turns.running) throw new Error(BUSY_MESSAGE);
		const client = await this.ready();
		this.turns.userMessage(typed, []);
		if (name === "compact") {
			await client.request("thread/compact/start", { threadId: this.threadId });
			return;
		}
		await client.request("review/start", {
			threadId: this.threadId,
			target: rest
				? { type: "custom", instructions: rest }
				: { type: "uncommittedChanges" },
		});
	}

	/** `/new` and `/clear`: a fresh thread, recorded so Resume continues it. */
	private async newConversation(client: Client): Promise<void> {
		const result = parsed(
			ThreadResult,
			await client.request(
				"thread/start",
				threadParams(this.options.projectDir, this.settings, this.workspace),
			),
		);
		if (!result) throw new Error("Codex did not start a new conversation.");
		const old = this.threadId;
		if (old)
			void client
				.request("thread/unsubscribe", { threadId: old })
				.catch(() => undefined);
		this.endConversationState("interrupted");
		this.mapper = new CodexItemMapper();
		this.usageReported = false;
		this.turns.resetCollaboration();
		this.title.reset();
		this.adoptThread(result);
		this.context = await this.startingContext();
		this.sink.conversationReset(this.context);
		void this.mcp.read(client);
	}

	async set(change: ChatSettingsChange): Promise<void> {
		this.settings = changedSettings(this.settings, change, this.models);
		this.broadcastSettings();
		if (change.model !== undefined && !this.usageReported)
			await this.sendStartingContext();
	}

	/** Nothing used yet, with the window when it is known (SPEC.md section 10.8). */
	private async startingContext(): Promise<ContextFigures> {
		const windowTokens = await this.windows.of(this.settings.model);
		return { usedTokens: 0, windowTokens, cache: null };
	}

	private async sendStartingContext(): Promise<void> {
		this.context = await this.startingContext();
		this.sink.context(this.context);
	}

	private broadcastSettings(): void {
		const { model, effort, mode } = this.settings;
		if (!model) return;
		this.sink.settings({ agent: "codex", model, effort: effort || "medium", mode });
	}
}
