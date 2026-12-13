import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type {
	PermissionMode,
	PermissionResult,
	Query,
	SDKMessage,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
	CHAT_START_SETTINGS,
	type ChatAttachment,
	type ChatOpenCard,
	type ChatQuestion,
	type ChatShellItem,
	chatStartMode,
	isShellCommand,
	shellCommandText,
} from "@portikus/contracts";
import type { Logger } from "@portikus/observability";
import type {
	CardAnswer,
	CardOutcome,
	ChatAgent,
	ChatEventBody,
	ChatRenameResult,
	ChatSettingsChange,
	ChatSink,
} from "./agent.js";
import { userContent } from "./attachments.js";
import {
	CLAUDE_MODES,
	type ClaudeLimitWindows,
	ClaudeMessageMapper,
	cardForTool,
	decisionForOption,
	PERMISSION_OPTION,
	permissionResult,
	questionResult,
	type ToolAsk,
	UNANSWERED_CAPABILITY,
} from "./claude-adapter.js";
import { type ClaudeSettings, nextClaudeSettings } from "./claude-settings.js";
import { readClaudeSignIn } from "./claude-sign-in.js";
import {
	ContextTracker,
	fromTranscript,
	windowFromModelUsage,
} from "./context-usage.js";
import { ChatCore, type ChatCoreOptions } from "./core.js";
import { fitTurns, type Handoff, handoffText, turnsFor } from "./handoff.js";
import { InputQueue } from "./input-queue.js";
import { ELICITATION_NOTICE, refreshMcp } from "./mcp-status.js";
import { ModelList } from "./model-list.js";
import { splitSuggestions } from "./permission-rules.js";
import { PlanUsage } from "./plan-usage.js";
import { type ChatSdk, liveRenameOf, realSdk, sideQuestionOf } from "./sdk.js";
import { toSdkEffort, toSdkPermissionMode } from "./sdk-settings.js";
import { chatSessionWriter, readSavedFigures } from "./session-record.js";
import { SessionRules } from "./session-rules.js";
import {
	runningShell,
	runShellCommand,
	SHELL_RUNNING_MESSAGE,
	shellRefusal,
	shellTranscript,
	withoutKind,
} from "./shell-command.js";
import { SlashCommandList } from "./slash-commands.js";
import { carriesHandoff, replayHistory, sinceHandoff } from "./snapshot.js";
import { SubagentStreams } from "./subagents.js";
import { ChatTitle } from "./titles.js";

/** The longest the host waits to read the model list before it opens its socket. */
const MODELS_WAIT_MS = 3000;

/** The longest one settings change may wait on Claude before it is given up. */
export const SETTINGS_CHANGE_TIMEOUT_MS = 30_000;

/** What the browser is told when Claude does not take a settings change in time. */
const SETTINGS_TIMEOUT_MESSAGE =
	"Claude did not answer the settings change in time. Try again.";

/** The chat command that reads the MCP servers instead of reaching Claude. */
const MCP_COMMAND = /^\/mcp\s*$/;

/** The shared, unmodified Claude Code binary (SPEC.md §10.1). */
const CLAUDE_PATH = "/opt/portikus/coding-agents/bin/claude";

export interface ChatHostOptions {
	terminalId: string;
	/**
	 * The Claude session this tab runs, as `recordChatSession` resolved it;
	 * absent means the terminal id (SPEC.md §10.8).
	 */
	sessionId?: string;
	/** The chat's project directory, also Claude's working directory. */
	projectDir: string;
	homeDir: string;
	socketDir: string;
	log: Logger;
	/** Posts plan limits to the loopback receiver (SPEC.md §10.1). */
	postLimits: (windows: ClaudeLimitWindows) => Promise<void>;
	/** Posts the conversation title to the loopback receiver (ADR 0074). */
	postTitle: (title: string | null) => Promise<void>;
	/** For tests only: another Claude Code binary. */
	claudePath?: string;
	/** For tests only: a stand-in for the SDK. */
	sdk?: ChatSdk;
	/** For tests only: the `!` command time limit. */
	shellTimeoutMs?: number;
	swap?: ChatCoreOptions["swap"];
}

export type { ChatSdk };

/** A chat tab's host running Claude through the Agent SDK (ADR 0069). */
export class ChatHost extends ChatCore {
	constructor(options: ChatHostOptions) {
		super(options, new ClaudeAgent(options), "claude");
	}
}

/** The Claude driver behind the chat core: the Agent SDK in, chat events out. */
class ClaudeAgent implements ChatAgent {
	private sink!: ChatSink;
	private readonly sdk: ChatSdk;
	private session: Query | null = null;
	/** A session being started, shared so concurrent sends start only one. */
	private starting: Promise<void> | null = null;
	private input: InputQueue | null = null;
	/** Aborted when the session ends, which closes its open cards. */
	private ended = new AbortController();
	private mapper = new ClaudeMessageMapper();
	private turnRunning = false;
	private interrupting = false;
	/** The `!` command running now, for an attachment that arrives mid-run. */
	private shell: ChatShellItem | null = null;
	private shellStop: AbortController | null = null;
	/** A message is being read in, so a `!` waits as for a turn. */
	private sending = false;
	/** Each transcript append still owes an empty result, which ends no turn. */
	private quietResults = 0;
	/** Appends kept back while a turn runs, so they never land mid-turn (ADR 0073). */
	private heldAppends: SDKUserMessage[] = [];
	private readonly planUsage: PlanUsage;
	private readonly title: ChatTitle;
	private readonly commands = new SlashCommandList((commands) =>
		this.sink.commands(commands),
	);
	private context = new ContextTracker();
	/** The session's init said a skipped question may be marked so. */
	private reportSkipped = false;
	private readonly modelList = new ModelList((models) => this.sink.models(models));
	/**
	 * The last settings change still running, which the next one waits for. A
	 * new session starts a fresh one, so a change stuck on the old session
	 * never holds up the new.
	 */
	private settingsQueue: Promise<void> = Promise.resolve();
	private settings: ClaudeSettings = {
		...CHAT_START_SETTINGS,
	};

	private readonly rules = new SessionRules(
		async (rules) => {
			await this.session?.applyFlagSettings({
				permissions:
					rules.length > 0 ? { allow: rules.map((held) => held.rule) } : null,
			});
		},
		() => this.sink.rules(this.rules.held),
	);

	/** The handoff this session's part of the chat starts at, if the tab has swapped. */
	private handoffId: string | null = null;
	/** The handoff text the next prompt carries, until it is sent. */
	private handoffPrefix = "";

	/** The Claude session in force; /clear moves the tab to a new one. */
	private sessionId: string;
	private readonly subagents: SubagentStreams;
	/** The session in force answers side questions (ADR 0083). */
	private sideQuestions = false;
	/** Writes the tab's session record one at a time, so a /clear pair ends at the newer. */
	private readonly recordSession: (sessionId: string) => Promise<void>;

	constructor(private readonly options: ChatHostOptions) {
		this.sdk = options.sdk ?? realSdk;
		this.recordSession = chatSessionWriter(options.homeDir, options.terminalId);
		this.subagents = new SubagentStreams({
			sdk: this.sdk,
			projectDir: options.projectDir,
			terminalId: options.terminalId,
			sessionId: () => this.sessionId,
		});
		this.planUsage = new PlanUsage(options.postLimits);
		this.title = new ChatTitle(this.sdk, options.projectDir, options.postTitle);
		this.sessionId = options.sessionId ?? options.terminalId;
	}

	async start(sink: ChatSink): Promise<void> {
		this.sink = sink;
		// A restarted or resumed chat shows its saved size and cache until the next
		// request (SPEC.md §10.8); a swap has already dropped the other agent's.
		const saved = await readSavedFigures(this.options.homeDir, this.options.terminalId);
		if (saved) this.context.seed(saved);
		sink.modes([...CLAUDE_MODES]);
		this.broadcastSettings();
		void this.checkSignIn();
		await this.ensureSession();
		// The socket opens once the model list is read (or has taken too long), so a
		// first attach gets the list ahead of the settings that use it.
		await this.modelList.settled(MODELS_WAIT_MS);
	}

	/** Asks Claude Code itself in a process of its own, so a send never waits on it. */
	async checkSignIn(): Promise<void> {
		this.sink.signIn(
			await readClaudeSignIn(
				this.options.claudePath ?? CLAUDE_PATH,
				this.options.projectDir,
			),
		);
	}

	/** Present only while the session in force can answer side questions. */
	get askSide(): ChatAgent["askSide"] {
		return this.sideQuestions ? this.answerSide : undefined;
	}

	/**
	 * A side question goes to Claude Code with no tools and leaves no trace
	 * in the transcript; nothing of it is logged (ADR 0012, ADR 0083).
	 */
	private readonly answerSide: NonNullable<ChatAgent["askSide"]> = async (
		text,
		earlier,
		emit,
		signal,
	) => {
		await this.ensureSession();
		const session = this.session;
		const ask = session ? sideQuestionOf(session) : null;
		if (!ask)
			throw new Error("This version of Claude Code cannot take side questions.");
		const answer = await ask(text, {
			history: earlier.map((exchange) => ({
				question: exchange.question,
				response: exchange.answer,
			})),
			signal,
		});
		if (signal.aborted) return;
		if (!answer) throw new Error("Claude gave no answer to that side question.");
		emit({
			type: "message",
			id: randomUUID(),
			role: "assistant",
			markdown: answer.response,
		});
	};

	/** Stop Claude. The transcript stays. */
	async stop(): Promise<void> {
		this.session?.close();
		this.session = null;
	}

	private ensureSession(): Promise<void> {
		if (this.session) return Promise.resolve();
		this.starting ??= this.startSession().finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	private async startSession(): Promise<void> {
		const { projectDir } = this.options;
		const sessionId = this.sessionId;
		const exists = await this.sdk
			.sessionExists(sessionId, projectDir)
			.catch(() => false);
		const input = new InputQueue();
		const ended = new AbortController();
		// Leave CLAUDE_CODE_ENTRYPOINT at the SDK's own value: Claude Code treats
		// an unrecognized label as a print (-p) session, which bills a classifier
		// call on every auto-mode tool use and rejects Console API credits.
		const session = this.sdk.query({
			prompt: input,
			options: {
				cwd: projectDir,
				// `claude --resume <session id>` in a terminal continues this chat;
				// after /clear the id is the new session's.
				...(exists ? { resume: sessionId } : { sessionId }),
				pathToClaudeCodeExecutable: this.options.claudePath ?? CLAUDE_PATH,
				includePartialMessages: true,
				// A subagent's whole conversation, for its read-only view.
				forwardSubagentText: true,
				effort: toSdkEffort(this.settings.effort),
				permissionMode: toSdkPermissionMode(this.settings.mode),
				// The picker offers bypass, so the SDK must allow switching to it.
				allowDangerouslySkipPermissions: true,
				...(this.settings.model === "default" ? {} : { model: this.settings.model }),
				canUseTool: (toolName, toolInput, ask) =>
					this.ask(toolName, toolInput, ask, ended.signal),
				// The chat has no form for an MCP server's request for input.
				onElicitation: async () => {
					this.sink.emit({ type: "error", message: ELICITATION_NOTICE });
					return { action: "decline" };
				},
				// Claude Code's own messages may quote the student's work.
				stderr: () => undefined,
			},
		});
		this.session = session;
		this.settingsQueue = Promise.resolve();
		this.sideQuestions = sideQuestionOf(session) !== null;
		this.input = input;
		this.ended = ended;
		this.mapper = new ClaudeMessageMapper();
		this.quietResults = 0;
		this.rules.reset();
		void this.pump(session);
		void this.refreshCommands(session);
		void this.refreshMcpServers(session);
		void this.refreshPlanUsage(session);
		void this.refreshWindow(session, undefined);
		void this.refreshModels(session);
		void this.title.refresh(sessionId);
	}

	/** Raise a card and wait for its answer; the card closes when the ask is withdrawn. */
	private ask(
		toolName: string,
		input: Record<string, unknown>,
		ask: ToolAsk & { signal: AbortSignal },
		ended: AbortSignal,
	): Promise<PermissionResult> {
		const card = cardForTool(toolName, input, ask);
		return new Promise<PermissionResult>((resolve) => {
			this.sink.openCard(
				card,
				(answer) => this.settleCard(card, input, ask, answer, ended, resolve),
				AbortSignal.any([ask.signal, ended]),
			);
		});
	}

	private settleCard(
		card: ChatOpenCard,
		input: Record<string, unknown>,
		ask: ToolAsk,
		answer: CardAnswer,
		ended: AbortSignal,
		resolve: (result: PermissionResult) => void,
	): CardOutcome | Promise<CardOutcome> {
		if (answer.type === "closed") {
			resolve({
				behavior: "deny",
				message: ended.aborted ? "The session ended." : "Cancelled.",
			});
			return {};
		}
		if (answer.type === "question") {
			const questions = card.type === "question" ? card.questions : [];
			resolve(
				questionResult(
					input,
					questions as ChatQuestion[],
					answer.answers,
					answer.notes,
					this.reportSkipped,
				),
			);
			return {};
		}
		const { optionId } = answer;
		const result = () =>
			resolve(permissionResult(optionId, input, ask, { message: answer.message }));
		if (optionId !== PERMISSION_OPTION.allowAlways || !ask.suggestions) {
			result();
			return { decision: decisionForOption(optionId) };
		}
		// Always allow grants the session rules before Claude goes on.
		return this.rules
			.grant(splitSuggestions(ask.suggestions).sessionRules)
			.then(
				(): CardOutcome => ({ decision: decisionForOption(optionId) }),
				// The student chose to allow, so the tool still runs this once.
				(): CardOutcome => ({
					decision: "allowed",
					error:
						"Allowed this once. The Always allow rule could not be saved, so Claude will ask again next time.",
				}),
			)
			.finally(result);
	}

	/**
	 * Read the models Claude Code offers. A new chat on a model without
	 * Auto starts at Ask, not Auto (SPEC.md §10.8).
	 */
	private async refreshModels(session: Query): Promise<void> {
		const models = await this.modelList.refresh(
			() => session.supportedModels(),
			() => this.session === session,
		);
		if (!models || this.settings.mode !== CHAT_START_SETTINGS.mode) return;
		const mode = chatStartMode(models, this.settings.model);
		if (mode === this.settings.mode) return;
		const sdkMode = toSdkPermissionMode(mode);
		if (sdkMode) await session.setPermissionMode(sdkMode).catch(() => undefined);
		this.settings.mode = mode;
		this.broadcastSettings();
	}

	/** A main-thread request finished: tell every attachment how full the context is. */
	private requestMade(message: SDKMessage): void {
		if (message.type !== "assistant") return;
		const next = this.context.request(message, Date.now());
		if (next) this.sink.context(next, true);
	}

	/**
	 * Read the context window from the SDK, or from the result's
	 * `modelUsage` when the SDK cannot say. A failure keeps the last figure.
	 */
	private async refreshWindow(
		session: Query,
		modelUsage: Record<string, { contextWindow?: number }> | undefined,
	): Promise<void> {
		let window: number | null = null;
		try {
			const usage = await session.getContextUsage({ detail: "summary" });
			window = usage.maxTokens > 0 ? usage.maxTokens : null;
		} catch {
			// Older SDKs and some sessions cannot answer.
		}
		window ??= windowFromModelUsage(modelUsage, this.context.lastModel);
		if (this.session !== session || window === null) return;
		const next = this.context.window(window);
		if (next) this.sink.context(next);
	}

	/** Read the MCP servers' status; a failed read keeps the last list. */
	private refreshMcpServers(session: Query): Promise<boolean> {
		return refreshMcp(
			() => session.mcpServerStatus(),
			() => this.session === session,
			(servers) => this.sink.mcp(servers),
		);
	}

	private refreshPlanUsage(session: Query): Promise<void> {
		return this.planUsage.refresh(session, () => this.session === session);
	}

	/** Read the command descriptions, falling back to the names init gave. */
	private refreshCommands(session: Query): Promise<void> {
		return this.commands.refresh(
			() => session.supportedCommands(),
			() => this.session === session,
		);
	}

	private async pump(session: Query): Promise<void> {
		try {
			for await (const message of session) this.handle(message);
			this.options.log.info("claude session ended");
		} catch {
			this.options.log.warn("claude session failed");
		}
		if (this.session !== session) return;
		this.session = null;
		this.input = null;
		this.ended.abort();
		this.subagents.ended();
		if (this.turnRunning) this.finishTurn("error");
		this.sink.emit({
			type: "error",
			message: "Claude Code stopped. Send a message to resume.",
		});
	}

	private handle(message: SDKMessage): void {
		this.followSession(message);
		if (this.subagents.handle(message)) return;
		if (this.handleControl(message)) return;
		if (message.type === "stream_event" && !this.turnRunning) this.beginTurn();
		// Claude Code says so when a request fails because no one is signed in.
		if (message.type === "assistant" && message.error === "authentication_failed") {
			this.sink.signIn("signedOut");
		}
		this.requestMade(message);
		for (const event of this.mapper.map(message)) this.sink.emit(event);
	}

	/** Messages about the session rather than the conversation; true when handled. */
	private handleControl(message: SDKMessage): boolean {
		// A side question's only trace on the main stream (ADR 0083).
		if (
			message.type === "system" &&
			(message.subtype as string) === "control_request_progress"
		)
			return true;
		if (message.type === "system" && message.subtype === "init") {
			this.sessionStarted(message);
			return true;
		}
		// Always allow can switch the mode mid-turn; the picker shows the mode in force.
		if (message.type === "system" && message.subtype === "status") {
			if (message.permissionMode) this.modeChanged(message.permissionMode);
			return true;
		}
		if (message.type === "system" && message.subtype === "compact_boundary") {
			this.sink.compacted();
			return true;
		}
		if (message.type === "system" && message.subtype === "commands_changed") {
			if (this.session) this.commands.changed(message.commands);
			return true;
		}
		if (message.type === "rate_limit_event") {
			this.planUsage.rateLimit(message.rate_limit_info);
			return true;
		}
		if (message.type === "result") {
			this.resultArrived(message);
			return true;
		}
		return false;
	}

	private resultArrived(message: Extract<SDKMessage, { type: "result" }>): void {
		// `/rename` and Claude Code's own summary change the title with no event.
		void this.title.refresh(this.sessionId);
		// A transcript append's empty result ends no turn (ADR 0073).
		if (this.quietResults > 0 && message.num_turns === 0) {
			this.quietResults -= 1;
			return;
		}
		const status = this.interrupting
			? "interrupted"
			: message.is_error
				? "error"
				: "done";
		this.finishTurn(status);
		if (this.session) {
			void this.refreshPlanUsage(this.session);
			void this.refreshMcpServers(this.session);
			void this.refreshWindow(this.session, message.modelUsage);
		}
	}

	private sessionStarted(message: Extract<SDKMessage, { subtype: "init" }>): void {
		this.options.log.info(
			{ claudeCode: message.claude_code_version },
			"claude session started",
		);
		this.reportSkipped = message.capabilities?.includes(UNANSWERED_CAPABILITY) ?? false;
		this.commands.initKnown(message.slash_commands, message.terminal_slash_commands);
		if (this.session) {
			void this.refreshCommands(this.session);
			void this.refreshMcpServers(this.session);
		}
		this.settings.mode =
			message.permissionMode === "dontAsk" ? "default" : message.permissionMode;
		this.broadcastSettings();
	}

	private followSession(message: SDKMessage): void {
		const reported = "session_id" in message ? message.session_id : undefined;
		if (reported && reported !== this.sessionId) this.sessionChanged(reported);
	}

	/**
	 * Claude Code moved to a new session, as /clear does. The tab's record
	 * follows it so Resume and a restarted host continue it (SPEC.md §10.8).
	 */
	private sessionChanged(sessionId: string): void {
		this.sessionId = sessionId;
		this.handoffId = null;
		this.handoffPrefix = "";
		this.recordSession(sessionId).catch(() =>
			this.options.log.warn("could not record the new chat session"),
		);
		this.mapper = new ClaudeMessageMapper();
		this.context.figures = null;
		this.title.reset();
		void this.title.refresh(sessionId);
		this.subagents.reset();
		this.sink.conversationReset(this.context.current());
	}

	private modeChanged(mode: PermissionMode): void {
		const shown = mode === "dontAsk" ? "default" : mode;
		if (shown === this.settings.mode) return;
		this.settings.mode = shown;
		this.broadcastSettings();
	}

	private beginTurn(): void {
		this.turnRunning = true;
		this.interrupting = false;
		this.sink.emit({ type: "turn.started", at: Date.now() });
	}

	private finishTurn(status: "done" | "interrupted" | "error"): void {
		this.turnRunning = false;
		this.interrupting = false;
		this.sink.emit({ type: "turn.finished", status, at: Date.now() });
		this.flushAppends();
	}

	private flushAppends(): void {
		for (const message of this.heldAppends.splice(0)) {
			this.quietResults += 1;
			this.input?.push(message);
		}
	}

	/**
	 * The transcript's replay, and the context figures: the ones known now,
	 * else read from the transcript. An unreadable transcript replays nothing.
	 */
	async history(turnRunning: boolean): ReturnType<ChatAgent["history"]> {
		let replay: ReturnType<typeof replayHistory> = { events: [], truncated: false };
		let context = this.context.figures;
		try {
			const messages = await this.sdk.sessionMessages(
				this.sessionId,
				this.options.projectDir,
			);
			replay = replayHistory(sinceHandoff(messages, this.handoffId), turnRunning);
			context ??= fromTranscript(messages, this.context.windowTokens);
		} catch {
			this.options.log.warn("could not read the chat transcript");
		}
		// What is not known yet arrives as its own event once Claude Code answers.
		if (this.session && !this.modelList.current) void this.refreshModels(this.session);
		if (this.session && this.context.windowTokens === null) {
			void this.refreshWindow(this.session, undefined);
		}
		return { ...replay, context: context ?? this.context.current() };
	}

	/**
	 * Take in the other agent's turns (SPEC.md §10.8). Resuming its own
	 * session, Claude is told only what was said since it last spoke; a new
	 * session is told everything. The text goes with the next prompt, once.
	 */
	async adoptHandoff(handoff: Handoff): Promise<number> {
		this.handoffId = handoff.id;
		const messages = await this.sdk
			.sessionMessages(this.sessionId, this.options.projectDir)
			.catch(() => []);
		if (messages.some((entry) => carriesHandoff(entry, handoff.id))) return 0;
		const turns = turnsFor(handoff.log, "claude", messages.length > 0);
		const { kept, dropped } = fitTurns(turns, this.context.windowTokens);
		this.handoffPrefix = handoffText(handoff.id, kept, dropped);
		return dropped;
	}

	/** Claude's whole part of the conversation, for the next swap. */
	async transcript(): Promise<ChatEventBody[]> {
		const messages = await this.sdk.sessionMessages(
			this.sessionId,
			this.options.projectDir,
		);
		return replayHistory(
			sinceHandoff(messages, this.handoffId),
			false,
			undefined,
			Number.POSITIVE_INFINITY,
		).events;
	}

	/** A `!` command still running; its "done" event follows. */
	inProgress(): ChatEventBody[] {
		return this.shell ? [{ type: "shell", ...withoutKind(this.shell) }] : [];
	}

	watchSubagent(socket: Socket, id: string): Promise<void> {
		return this.subagents.watch(socket, id);
	}

	unwatchSubagent(socket: Socket, id: string): void {
		this.subagents.unwatch(socket, id);
	}

	rename(title: string): Promise<ChatRenameResult> {
		const live = this.session ? liveRenameOf(this.session) : null;
		const sessionId = this.sessionId;
		return this.title.answerRename(
			sessionId,
			title,
			live ? (text) => live(text, sessionId) : undefined,
		);
	}

	revokeRule(rule: string): Promise<void> {
		return this.rules.revoke(rule);
	}

	async interrupt(): Promise<void> {
		this.shellStop?.abort();
		if (this.session && this.turnRunning) {
			this.interrupting = true;
			await this.session.interrupt();
		}
	}

	runsLocally(text: string): boolean {
		return MCP_COMMAND.test(text);
	}

	async send(text: string, attachments: ChatAttachment[]): Promise<void> {
		if (MCP_COMMAND.test(text)) return this.runMcpCommand();
		if (this.shell) throw new Error(SHELL_RUNNING_MESSAGE);
		if (isShellCommand(text)) return this.runShell(shellCommandText(text), attachments);
		this.sending = true;
		try {
			await this.sendMessage(text, attachments);
		} finally {
			this.sending = false;
		}
	}

	/** `/mcp`: read the servers afresh and send the list; no turn, no model. */
	private async runMcpCommand(): Promise<void> {
		await this.ensureSession();
		const session = this.session;
		if (!session || !(await this.refreshMcpServers(session))) {
			throw new Error("Could not read the MCP servers.");
		}
	}

	private async sendMessage(text: string, attachments: ChatAttachment[]) {
		// A slash command must stay first in its prompt, so the handoff waits for a message.
		const prefix = text.startsWith("/") ? "" : this.handoffPrefix;
		const content = await userContent(
			this.options.homeDir,
			this.options.projectDir,
			prefix + text,
			attachments,
		);
		if (content.length === 0) return;
		await this.ensureSession();
		const uuid = randomUUID();
		this.input?.push({
			type: "user",
			message: { role: "user", content },
			parent_tool_use_id: null,
			uuid,
		} as SDKUserMessage);
		if (prefix !== "") this.handoffPrefix = "";
		this.sink.emit({
			type: "message",
			id: uuid,
			role: "user",
			markdown: text,
			...(attachments.length > 0 ? { attachments } : {}),
		});
		if (!this.turnRunning) this.beginTurn();
	}

	/**
	 * Run a `!` command with no model, then add it and its output to the
	 * transcript without starting a turn, so Claude reads both with the next
	 * message (ADR 0073). Neither is logged.
	 */
	private async runShell(
		command: string,
		attachments: ChatAttachment[],
	): Promise<void> {
		const busy = this.turnRunning || this.sending;
		const refused = shellRefusal("Claude", command, attachments.length, busy);
		if (refused) throw new Error(refused);
		const id = randomUUID();
		this.shell = runningShell(id, command);
		this.sink.emit({ type: "shell", ...withoutKind(this.shell) });
		let done: ChatShellItem = { ...this.shell, state: "done" };
		this.shellStop = new AbortController();
		try {
			await this.ensureSession();
			const run = await runShellCommand(command, {
				cwd: this.options.projectDir,
				timeoutMs: this.options.shellTimeoutMs,
				signal: this.shellStop.signal,
			});
			this.heldAppends.push(...shellTranscript(id, command, run));
			if (!this.turnRunning) this.flushAppends();
			const { output, exitCode, truncated } = run;
			done = { ...done, output, exitCode, truncated };
		} finally {
			this.shell = null;
			this.shellStop = null;
			this.sink.emit({ type: "shell", ...withoutKind(done) });
		}
	}

	/**
	 * Each change is worked out from the settings the one before it left, so
	 * two browsers changing through here never undo each other's step (SPEC.md
	 * §10.8). The model list refresh and the mode sync write outside this
	 * queue. A failed change rejects its own caller and not the next one.
	 */
	set(change: ChatSettingsChange): Promise<void> {
		const run = this.settingsQueue.then(() => this.applyWithinTimeout(change));
		this.settingsQueue = run.catch(() => undefined);
		return run;
	}

	/**
	 * A control call that Claude never answers must not hold every later change
	 * back. The slow change is abandoned: when it finally settles it writes and
	 * broadcasts nothing, and the next change is worked out from what is stored.
	 */
	private async applyWithinTimeout(change: ChatSettingsChange): Promise<void> {
		const abandoned = { value: false };
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				abandoned.value = true;
				reject(new Error(SETTINGS_TIMEOUT_MESSAGE));
			}, SETTINGS_CHANGE_TIMEOUT_MS);
		});
		try {
			await Promise.race([this.applySettings(change, abandoned), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async applySettings(
		change: ChatSettingsChange,
		abandoned: { value: boolean },
	): Promise<void> {
		const steps = nextClaudeSettings(this.settings, change, this.modelList.current);
		// Each step is stored as soon as the SDK takes it. Whatever was taken is
		// broadcast, also when a later step fails, so every browser shows what
		// the chat now runs with (SPEC.md §10.8).
		const session = this.session;
		// Given up on, or answered by a session that a newer one has replaced.
		const gone = () =>
			abandoned.value ||
			(session !== null && this.session !== null && this.session !== session);
		const before = { ...this.settings };
		const failures: unknown[] = [];
		try {
			if (steps.model !== undefined) {
				await session?.setModel(steps.model);
				if (gone()) return;
				this.settings.model = steps.model;
				// Another model may have another context window.
				if (session) void this.refreshWindow(session, undefined);
			}
			if (steps.effort !== undefined) {
				try {
					await session?.applyFlagSettings({ effortLevel: toSdkEffort(steps.effort) });
					if (gone()) return;
					this.settings.effort = steps.effort;
				} catch (error) {
					if (gone()) return;
					// The mode that goes with it, such as Ask on a model without
					// Auto or the one a new chat restores, must still follow.
					failures.push(error);
				}
			}
			if (steps.mode !== undefined) {
				const sdkMode = toSdkPermissionMode(steps.mode);
				if (sdkMode) await session?.setPermissionMode(sdkMode);
				if (gone()) return;
				this.settings.mode = steps.mode;
			}
		} catch (error) {
			if (gone()) return;
			failures.push(error);
		}
		const changed =
			before.model !== this.settings.model ||
			before.effort !== this.settings.effort ||
			before.mode !== this.settings.mode;
		if (failures.length === 0 || changed) this.broadcastSettings();
		if (failures.length > 0) throw failures[0];
	}

	private broadcastSettings(): void {
		this.sink.settings({ agent: "claude", ...this.settings });
	}
}
