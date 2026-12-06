import { z } from "zod";
import { SideAskMessage, SideEndMessage, SideStopMessage } from "./chat-side.js";
import {
	HandoffNoteHash,
	HandoffNotePath,
	HandoffNoteText,
	HandoffNotice,
	HandoffReview,
} from "./handoff-note.js";
import { StepUpKind } from "./step-up.js";
import { CodingAgent, TerminalId } from "./terminal.js";

export * from "./chat-side.js";

/**
 * The chat socket between the workspace agent, the API relay and the
 * browser (SPEC.md §10.8). Nothing here names a particular agent's SDK, so
 * a second agent can produce the same events.
 */

/** Largest frame the browser may send; attachments travel as paths, so this is ample. */
export const MAX_CHAT_CLIENT_FRAME_BYTES = 1024 * 1024;
/** Largest frame the server may send: a 5 MiB image as base64 plus its envelope. */
export const MAX_CHAT_SERVER_FRAME_BYTES = 8 * 1024 * 1024;
/** Largest decoded image in a tool result. */
export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
/** Most files one `send` may attach. */
export const MAX_CHAT_ATTACHMENTS = 10;
/** Longest prompt text one `send` may carry. */
export const MAX_CHAT_TEXT_CHARS = 100_000;
/** Longest deny reason or "keep planning" text a permission answer may carry. */
const MAX_CHAT_ANSWER_MESSAGE_CHARS = 2000;
/** Longest conversation title shown for a chat tab. */
export const MAX_AGENT_TITLE_CHARS = 80;
export const MAX_CHAT_QUESTIONS = 4;
export const MIN_CHAT_QUESTION_OPTIONS = 2;
export const MAX_CHAT_QUESTION_OPTIONS = 4;
/** The model is asked for 12 characters but does not always obey. */
export const MAX_CHAT_QUESTION_HEADER_CHARS = 40;

/**
 * A permission mode's id. Each host names its own modes and lists them in a
 * `modes` event, so the contract bounds the string instead of listing ids
 * (Claude's are `default`, `acceptEdits`, `plan`, `auto` and
 * `bypassPermissions`).
 */
export const ChatPermissionMode = z
	.string()
	.max(40)
	.regex(/^[A-Za-z][A-Za-z0-9_-]*$/);
export type ChatPermissionMode = z.infer<typeof ChatPermissionMode>;

/**
 * A reasoning effort's id. Each model lists its own `efforts`, because an
 * agent adds levels without notice; the web words the ones it knows and shows
 * an unknown one as written.
 */
export const ChatEffort = z
	.string()
	.max(32)
	.regex(/^[a-z][a-z0-9_-]*$/);
export type ChatEffort = z.infer<typeof ChatEffort>;

/**
 * A model as Claude Code names it: a short name such as `opus`, which means
 * the newest version, or a full ID such as `claude-opus-4-8`, which pins one.
 * The characters allowed include the brackets of a suffix like `[1m]`.
 */
export const ChatModel = z
	.string()
	.max(100)
	.regex(/^[a-z0-9][a-z0-9.\-[\]]*$/);
export type ChatModel = z.infer<typeof ChatModel>;

/** What a chat starts at when the project has no last-used settings (SPEC.md §10.8). */
export const CHAT_START_SETTINGS: {
	model: ChatModel;
	effort: ChatEffort;
	mode: ChatPermissionMode;
} = { model: "opus", effort: "medium", mode: "auto" };

/** Codex's own default mode, Auto: where a Codex chat starts (SPEC.md §10.8). */
export const CODEX_DEFAULT_MODE = "onRequest";

/** Codex's Full access mode, which switches its safety checks off, so it is never carried into a new chat. */
export const CODEX_FULL_ACCESS_MODE = "fullAccess";

/** Most models one `models` event lists. */
export const MAX_CHAT_MODELS = 50;

/** Most efforts one model lists. */
export const MAX_CHAT_EFFORTS = 10;

/** One model the agent offers the account, as its host lists it. */
export const ChatModelInfo = z.object({
	value: ChatModel,
	/** The full ID the value means today; a short name's current version. */
	resolvedModel: z.string().max(100).optional(),
	displayName: z.string().max(100),
	description: z.string().max(300),
	supportsAutoMode: z.boolean(),
	/**
	 * The efforts this model accepts, lowest first, and the one it uses when
	 * none is chosen. A host from before these fields leaves them out.
	 */
	efforts: z.array(ChatEffort).max(MAX_CHAT_EFFORTS).optional(),
	defaultEffort: ChatEffort.optional(),
});
export type ChatModelInfo = z.infer<typeof ChatModelInfo>;

/**
 * The permission mode a new chat starts at on this model: Auto, or Ask when
 * the model says it does not support Auto (SPEC.md §10.8).
 */
export function chatStartMode(
	models: readonly ChatModelInfo[],
	model: string,
): ChatPermissionMode {
	const unsupported =
		models.find((row) => row.value === model)?.supportsAutoMode === false;
	return unsupported ? "default" : CHAT_START_SETTINGS.mode;
}

/** The three picker values one agent keeps. */
export const ChatAgentSettings = z
	.object({ model: ChatModel, effort: ChatEffort, mode: ChatPermissionMode })
	.strict();
export type ChatAgentSettings = z.infer<typeof ChatAgentSettings>;

/**
 * The picker values a student last used in one project, which a new chat
 * there starts with (SPEC.md §10.8). Only these values, never content.
 * Claude's keep their flat keys; Codex's sit beside them.
 */
export const ChatLastSettings = z
	.object({
		model: ChatModel,
		effort: ChatEffort,
		mode: ChatPermissionMode,
		/** Read each reply aloud; optional so a client from before it still saves. */
		readAloud: z.boolean().optional(),
		/** The agent the student used last; absent means Claude. */
		agent: CodingAgent.optional(),
		codex: ChatAgentSettings.optional(),
	})
	.strict();
export type ChatLastSettings = z.infer<typeof ChatLastSettings>;

/**
 * A stored value read back: a missing or unreadable one becomes the value a
 * new chat starts with, and Bypass permissions is never carried into a new
 * chat, so it comes back as Auto (SPEC.md §10.8).
 */
export const StoredChatSettings = z
	.object({
		model: ChatModel.catch(CHAT_START_SETTINGS.model),
		effort: ChatEffort.catch(CHAT_START_SETTINGS.effort),
		mode: ChatPermissionMode.catch(CHAT_START_SETTINGS.mode),
		readAloud: z.boolean().catch(false),
		agent: CodingAgent.optional().catch(undefined),
		codex: ChatAgentSettings.optional().catch(undefined),
	})
	.transform((value) => ({
		...value,
		mode: value.mode === "bypassPermissions" ? "auto" : value.mode,
	}));

/** SVG is refused because it can carry script. */
export const ChatImageMediaType = z.enum([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);
export type ChatImageMediaType = z.infer<typeof ChatImageMediaType>;

/** Decoded size of base64 data, without decoding it. */
export function decodedBase64Bytes(data: string): number {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	return Math.floor((data.length * 3) / 4) - padding;
}

const Base64Image = z
	.string()
	// A flat character class: a grouped pattern overflows the stack on megabytes.
	.regex(/^[A-Za-z0-9+/]*={0,2}$/, { message: "Not base64" })
	.refine((data) => data.length % 4 === 0, { message: "Not base64" })
	.refine((data) => decodedBase64Bytes(data) <= MAX_CHAT_IMAGE_BYTES, {
		message: "Image too large",
	});

/** A project-relative path: no leading slash and no `..` segment. */
const ProjectRelativePath = z
	.string()
	.min(1)
	.max(4096)
	.refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), {
		message: "Path must be project-relative",
	});

/**
 * When the prompt cache was last used and how long it lives: Claude's five
 * minutes or one hour, or Codex's 30 minutes (SPEC.md §10.8).
 */
export const ChatCacheFigures = z.object({
	/** Epoch milliseconds the cache was last written or read. */
	at: z.number().int().nonnegative(),
	ttlSeconds: z.union([z.literal(300), z.literal(1800), z.literal(3600)]),
});

export const ChatAttachment = z.object({ path: ProjectRelativePath }).strict();
export type ChatAttachment = z.infer<typeof ChatAttachment>;

const Attachments = z.array(ChatAttachment).max(MAX_CHAT_ATTACHMENTS);

export const ChatMessage = z.object({
	id: z.string().min(1),
	role: z.enum(["user", "assistant"]),
	markdown: z.string(),
	attachments: Attachments.optional(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

const QuestionFields = {
	question: z.string().min(1),
	header: z.string().max(MAX_CHAT_QUESTION_HEADER_CHARS),
	multiSelect: z.boolean(),
};

const QuestionOption = z.object({
	label: z.string().min(1),
	description: z.string(),
	preview: z.string().optional(),
});

/**
 * One question, shaped like Claude's `AskUserQuestionInput`. The terminal
 * question hook keeps this strict shape (ADR 0075).
 */
export const ChatQuestion = z.object({
	...QuestionFields,
	options: z
		.array(QuestionOption)
		.min(MIN_CHAT_QUESTION_OPTIONS)
		.max(MAX_CHAT_QUESTION_OPTIONS),
});
export type ChatQuestion = z.infer<typeof ChatQuestion>;

/**
 * A question on a chat card, from either agent: it may have no options (the
 * student types the answer) and may ask for a secret, which the browser
 * masks. Every `ChatQuestion` is also one of these.
 */
export const ChatCardQuestion = z.object({
	...QuestionFields,
	options: z.array(QuestionOption).max(MAX_CHAT_QUESTION_OPTIONS),
	secret: z.boolean().optional(),
});
export type ChatCardQuestion = z.infer<typeof ChatCardQuestion>;

const Questions = z.array(ChatCardQuestion).min(1).max(MAX_CHAT_QUESTIONS);

/** Longest permission rule the host reports or the browser may revoke. */
export const MAX_CHAT_RULE_CHARS = 4096;

/**
 * A rule the student granted with "Always allow" that lasts only for this
 * chat session, in Claude Code's rule syntax such as `Bash(sed:*)`, with a
 * plain-English description (SPEC.md §10.8).
 */
export const ChatSessionRule = z.object({
	rule: z.string().min(1).max(MAX_CHAT_RULE_CHARS),
	description: z.string(),
});
export type ChatSessionRule = z.infer<typeof ChatSessionRule>;

/**
 * How the student answered a permission card, in words that do not depend on
 * the host's own option ids. Approving a plan is "allowed" and keeping
 * planning is "denied"; a card's `plan` field tells a plan card apart.
 */
export const ChatCardDecision = z.enum(["allowed", "allowedAlways", "denied"]);
export type ChatCardDecision = z.infer<typeof ChatCardDecision>;

/** Longest plan text a permission card carries. */
export const MAX_CHAT_PLAN_CHARS = 100_000;

const PermissionCardFields = {
	id: z.string().min(1),
	toolName: z.string().min(1),
	title: z.string(),
	input: z.json(),
	options: z
		.array(
			z.object({
				id: z.string().min(1),
				label: z.string().min(1),
				/** What choosing this button means; a host from before it omits it. */
				decision: ChatCardDecision.optional(),
			}),
		)
		.min(1),
	/** The plan the student is asked to approve, when the card asks for that. */
	plan: z.string().max(MAX_CHAT_PLAN_CHARS).optional(),
	/** Set only by the admin assistant; the student chat never sends them. */
	risk: z.enum(["change", "destructive"]).optional(),
	confirmText: z.string().min(1).max(200).optional(),
	/**
	 * Set only by the admin assistant, on an action that needs a step-up
	 * proof (SPEC.md section 5.3): approving it is refused while the
	 * session's 30-minute window is closed.
	 */
	stepUp: StepUpKind.optional(),
	/**
	 * Set only by the admin assistant: when the card stops being approvable,
	 * in epoch milliseconds (SPEC.md section 20.5, "Cards").
	 */
	expiresAt: z.number().int().positive().optional(),
	/**
	 * Set only by the admin assistant: the server's clock, epoch milliseconds,
	 * when it sent this frame, so the browser counts the time left from the
	 * card's arrival rather than trusting its own clock against `expiresAt`.
	 */
	now: z.number().int().positive().optional(),
	/**
	 * Set only by the admin assistant, on a card proposed after the
	 * conversation read text that students wrote or their code produced.
	 */
	untrustedNote: z.literal(true).optional(),
};

const QuestionCardFields = {
	id: z.string().min(1),
	questions: Questions,
};

/** A card still waiting for an answer, as sent in a snapshot. */
export const ChatOpenCard = z.discriminatedUnion("type", [
	z.object({ type: z.literal("permission"), ...PermissionCardFields }),
	z.object({ type: z.literal("question"), ...QuestionCardFields }),
]);
export type ChatOpenCard = z.infer<typeof ChatOpenCard>;

export const ChatToolOutputPart = z.discriminatedUnion("type", [
	z.object({ type: z.literal("text"), text: z.string() }),
	z.object({
		type: z.literal("image"),
		mediaType: ChatImageMediaType,
		data: Base64Image,
	}),
	/** A history image left out so the snapshot fits in one server frame. */
	z.object({ type: z.literal("imageOmitted"), mediaType: ChatImageMediaType }),
]);
export type ChatToolOutputPart = z.infer<typeof ChatToolOutputPart>;

/** One slash command the chat offers, as the host lists it. */
export const ChatCommand = z.object({
	/** The name without its leading slash. */
	name: z
		.string()
		.min(1)
		.max(64)
		.refine((name) => !name.startsWith("/"), { message: "No leading slash" }),
	description: z.string().max(200),
	argumentHint: z.string().max(100).optional(),
	/** Only the terminal Claude Code can run it; the chat shows it as unavailable. */
	terminalOnly: z.boolean(),
	/** What the student types before the name; absent means `/`. Codex skills use `$`. */
	prefix: z.enum(["/", "$"]).optional(),
});
export type ChatCommand = z.infer<typeof ChatCommand>;

/** Most slash commands one `commands` event lists. */
export const MAX_CHAT_COMMANDS = 200;

/** How one MCP server stands; never its address, tools or error text (ADR 0012). */
export const ChatMcpStatus = z.enum([
	"connected",
	"starting",
	"failed",
	"needsAuth",
	"disabled",
]);
export type ChatMcpStatus = z.infer<typeof ChatMcpStatus>;

export const ChatMcpServer = z.object({
	name: z.string().min(1).max(64),
	status: ChatMcpStatus,
});
export type ChatMcpServer = z.infer<typeof ChatMcpServer>;

/** Most MCP servers one `mcp` event lists. */
export const MAX_CHAT_MCP_SERVERS = 50;

/**
 * Whether the student is signed in to the chat's agent, as the agent itself
 * says. `unknown` means the host could not tell, and shows no warning.
 */
export const ChatSignIn = z.enum(["signedIn", "signedOut", "unknown"]);
export type ChatSignIn = z.infer<typeof ChatSignIn>;

/** One permission mode a host offers, as the picker draws it. */
export const ChatModeInfo = z.object({
	id: ChatPermissionMode,
	label: z.string().min(1).max(40),
	description: z.string().max(300),
	/**
	 * The mode switches safety checks off: the picker warns, and a new chat
	 * never starts in it (SPEC.md §10.8).
	 */
	warning: z.boolean(),
	/** The mode plans before acting. */
	plan: z.boolean(),
});
export type ChatModeInfo = z.infer<typeof ChatModeInfo>;

/** Most modes one `modes` event lists. */
export const MAX_CHAT_MODES = 10;

/** Longest command, and most output, a `!` shell command item keeps. */
export const MAX_CHAT_SHELL_COMMAND_CHARS = 4000;
export const MAX_CHAT_SHELL_OUTPUT_CHARS = 65_536;

const ShellCommandFields = {
	id: z.string().min(1),
	command: z.string().max(MAX_CHAT_SHELL_COMMAND_CHARS),
	output: z.string().max(MAX_CHAT_SHELL_OUTPUT_CHARS),
	/** Null while it runs, or when it was stopped without an exit code. */
	exitCode: z.number().int().nullable(),
	/** The output hit the cap and the rest was dropped. */
	truncated: z.boolean(),
	state: z.enum(["running", "done"]),
};

/** A `!` shell command and its output as a chat item. */
export const ChatShellItem = z.object({
	kind: z.literal("shell"),
	...ShellCommandFields,
});
export type ChatShellItem = z.infer<typeof ChatShellItem>;

/** The session is the terminal id, which is also the SDK session id. */
export const Envelope = {
	sessionId: TerminalId,
	seq: z.number().int().nonnegative(),
};

/**
 * Sent first on every attach. It holds the open cards and whether a turn
 * is running.
 * History follows it as ordinary events, one frame each with rising
 * `seq`: per turn `turn.started`, `message`, the `tool.*` events, then
 * `turn.finished` (left out for a turn still running). At most the last
 * 20 turns are replayed, and `truncated` says older turns exist. Tool
 * images older than the last 5 turns, or too large for one frame, are
 * replayed as `imageOmitted`. A reply streaming now follows as one
 * `text.delta` holding its text so far, then live events, then
 * `settings`.
 */
const SnapshotEvent = z.object({
	type: z.literal("snapshot"),
	...Envelope,
	cards: z.array(ChatOpenCard),
	turnRunning: z.boolean(),
	/** Turns older than the replayed ones exist. */
	truncated: z.boolean(),
});
const TurnStartedEvent = z.object({
	type: z.literal("turn.started"),
	...Envelope,
	/** Epoch milliseconds the turn started, from the transcript on replay. */
	at: z.number().int().nonnegative(),
});
const TextDeltaEvent = z.object({
	type: z.literal("text.delta"),
	...Envelope,
	messageId: z.string().min(1),
	text: z.string(),
});
const MessageEvent = z.object({
	type: z.literal("message"),
	...Envelope,
	...ChatMessage.shape,
});
const ToolStartedEvent = z.object({
	type: z.literal("tool.started"),
	...Envelope,
	id: z.string().min(1),
	name: z.string().min(1),
	title: z.string(),
	input: z.json(),
});
const ToolOutputEvent = z.object({
	type: z.literal("tool.output"),
	...Envelope,
	id: z.string().min(1),
	part: ChatToolOutputPart,
});
const ToolFinishedEvent = z.object({
	type: z.literal("tool.finished"),
	...Envelope,
	id: z.string().min(1),
	isError: z.boolean(),
});
const TurnFinishedEvent = z.object({
	type: z.literal("turn.finished"),
	...Envelope,
	status: z.enum(["done", "interrupted", "error"]),
	/** Epoch milliseconds the turn finished, from the transcript on replay. */
	at: z.number().int().nonnegative(),
});

const PermissionRequestedEvent = z.object({
	type: z.literal("permission.requested"),
	...Envelope,
	...PermissionCardFields,
});
/**
 * A card was answered or cleared. `decision` is present only when a
 * permission card was answered; a cancelled card, or one cleared when the
 * session ended, carries none. Older hosts omit it and older browsers
 * ignore it.
 */
const CardResolvedEvent = z.object({
	type: z.literal("card.resolved"),
	...Envelope,
	id: z.string().min(1),
	decision: ChatCardDecision.optional(),
});

/** The chat events and answer the admin assistant reuses as they are. */
export const ChatEventSchemas = {
	SnapshotEvent,
	TurnStartedEvent,
	TextDeltaEvent,
	MessageEvent,
	ToolStartedEvent,
	ToolOutputEvent,
	ToolFinishedEvent,
	PermissionRequestedEvent,
	CardResolvedEvent,
	TurnFinishedEvent,
};

/** Longest reason a rename failed. */
export const MAX_CHAT_RENAME_MESSAGE_CHARS = 200;

/** Longest Agent tool call id a watch may name. */
export const MAX_CHAT_TOOL_ID_CHARS = 200;
const ToolUseId = z.string().min(1).max(MAX_CHAT_TOOL_ID_CHARS);

/**
 * One event of a subagent's own conversation, numbered on a sequence of its
 * own that starts at each watch with a snapshot (no cards; `turnRunning`
 * while the subagent runs). Its whole run is one turn, which a
 * `turn.finished` ends.
 */
export const ChatSubagentEvent = z.discriminatedUnion("type", [
	SnapshotEvent,
	TurnStartedEvent,
	TextDeltaEvent,
	MessageEvent,
	ToolStartedEvent,
	ToolOutputEvent,
	ToolFinishedEvent,
	TurnFinishedEvent,
]);
export type ChatSubagentEvent = z.infer<typeof ChatSubagentEvent>;

/**
 * How a conversation has grown, counted by the host so a reload keeps it
 * (SPEC.md section 10.8). The first message's figures are its warm-up.
 */
export const ChatGrowthCounts = z.object({
	/** The first nonzero used-token figure; 0 until one arrives. */
	startTokens: z.number().int().nonnegative(),
	/** Messages the student has sent. */
	messages: z.number().int().nonnegative(),
	/** Requests to the model, one per figure with tokens in use. */
	requests: z.number().int().nonnegative(),
	/** Context size once the first message finished; 0 until it has. Older hosts leave it out. */
	firstMessageTokens: z.number().int().nonnegative().optional(),
	/** Requests to the model the first message took. */
	firstMessageRequests: z.number().int().nonnegative().optional(),
	/** Messages whose turn has finished, as of the last turn's end. */
	doneMessages: z.number().int().nonnegative().optional(),
	/** Context size when the last finished turn ended; 0 until one has. */
	doneTokens: z.number().int().nonnegative().optional(),
	/** Requests to the model by the end of the last finished turn. */
	doneRequests: z.number().int().nonnegative().optional(),
});
export type ChatGrowthCounts = z.infer<typeof ChatGrowthCounts>;

export const ChatServerEvent = z.discriminatedUnion("type", [
	SnapshotEvent,
	TurnStartedEvent,
	TextDeltaEvent,
	MessageEvent,
	ToolStartedEvent,
	ToolOutputEvent,
	ToolFinishedEvent,
	PermissionRequestedEvent,
	z.object({
		type: z.literal("question.requested"),
		...Envelope,
		...QuestionCardFields,
	}),
	CardResolvedEvent,
	TurnFinishedEvent,
	/**
	 * A subagent's conversation, sent only to an attachment watching that
	 * Agent tool call. It carries no `seq` of the chat's own: the watch
	 * numbers its events itself, so watching never leaves a gap in another
	 * attachment's sequence.
	 */
	z.object({
		type: z.literal("subagent"),
		sessionId: TerminalId,
		toolUseId: ToolUseId,
		event: ChatSubagentEvent,
	}),
	/**
	 * The side conversation's events (SPEC.md §10.2), sent to every attachment.
	 * Like a subagent frame it carries no `seq` of the chat's own. `ended`
	 * marks the end of the conversation (closed, /clear, an agent swap, the
	 * host stopping), whose event is an empty snapshot; the browser closes
	 * the pane only on it. A replay or a first ask never sets it.
	 */
	z.object({
		type: z.literal("side"),
		sessionId: TerminalId,
		ended: z.literal(true).optional(),
		event: ChatSubagentEvent,
	}),
	z.object({ type: z.literal("error"), ...Envelope, message: z.string() }),
	/**
	 * The answer to a `handoff.auto.copy` whose note is unchanged: the new
	 * conversation's first message, to copy. Sent only to the attachment
	 * that asked, with no `seq`, as `rename.result` is.
	 */
	z.object({
		type: z.literal("handoff.prompt"),
		id: z.uuid(),
		text: z.string(),
	}),
	/**
	 * The answer to a `rename`, sent only to the attachment that asked. Like a
	 * subagent frame it carries no `seq`, so other attachments see no gap.
	 */
	z.object({
		type: z.literal("rename.result"),
		ok: z.boolean(),
		message: z.string().max(MAX_CHAT_RENAME_MESSAGE_CHARS).optional(),
	}),
	/**
	 * The permission modes on offer, in picker order; sent on attach before
	 * the settings, as `models` is. A separate event, like each other list
	 * the host sends, so a host can change one without resending the rest.
	 */
	z.object({
		type: z.literal("modes"),
		...Envelope,
		modes: z.array(ChatModeInfo).max(MAX_CHAT_MODES),
	}),
	/** The student's MCP servers and how each stands; sent on attach after `commands`. */
	z.object({
		type: z.literal("mcp"),
		...Envelope,
		servers: z.array(ChatMcpServer).max(MAX_CHAT_MCP_SERVERS),
	}),
	/**
	 * Whether the student is signed in to the agent; sent on attach once the
	 * host has asked, and again after each check. Older hosts never send it.
	 */
	z.object({
		type: z.literal("signIn"),
		...Envelope,
		state: ChatSignIn,
	}),
	/**
	 * The chat changed agents here: a divider in the conversation.
	 * `droppedTurns` counts the oldest turns that did not fit the new
	 * agent's context window and were left out of the handoff. `failed`
	 * says the new agent could not take the conversation in, so it starts
	 * without it.
	 */
	z.object({
		type: z.literal("handoff"),
		...Envelope,
		from: CodingAgent,
		to: CodingAgent,
		droppedTurns: z.number().int().nonnegative(),
		failed: z.literal(true).optional(),
	}),
	/**
	 * The handoff note waiting for review, or null once it is continued or
	 * cancelled; sent on attach while one waits (SPEC.md §10.8).
	 */
	z.object({
		type: z.literal("handoff.review"),
		...Envelope,
		review: HandoffReview.nullable(),
	}),
	/**
	 * A divider where the chat started fresh from a handoff note. Sent again
	 * with the same id when its first message fails (`failed`) or is resent.
	 */
	z.object({
		type: z.literal("handoff.fresh"),
		...Envelope,
		id: z.uuid(),
		path: HandoffNotePath,
		/** The hash of the note as sent, which a resend checks the file against. */
		hash: HandoffNoteHash.optional(),
		failed: z.literal(true).optional(),
	}),
	/**
	 * A handoff note the host wrote on its own while the student was idle,
	 * shown as a notice where it was written and replayed on attach. Only
	 * the newest notice in a conversation offers its buttons.
	 */
	z.object({
		type: z.literal("handoff.auto"),
		...Envelope,
		...HandoffNotice.shape,
	}),
	z.object({
		type: z.literal("settings"),
		...Envelope,
		agent: CodingAgent,
		model: z.string().min(1),
		effort: ChatEffort,
		mode: ChatPermissionMode,
	}),
	/** The slash commands on offer; sent on attach and when the list changes. */
	z.object({
		type: z.literal("commands"),
		...Envelope,
		commands: z.array(ChatCommand).max(MAX_CHAT_COMMANDS),
	}),
	/**
	 * How full the context is and when the prompt cache goes cold; sent after
	 * each main-thread assistant message and on attach. `windowTokens` is null
	 * when the model's window is unknown.
	 */
	z.object({
		type: z.literal("context"),
		...Envelope,
		usedTokens: z.number().int().nonnegative(),
		windowTokens: z.number().int().positive().nullable(),
		cache: ChatCacheFigures.nullable(),
		/** The model id the agent reported (claude-opus-5-5); older hosts and a fresh chat leave it out. */
		model: z.string().max(200).optional(),
		/** The host's clock, epoch milliseconds, when it sent this; older hosts leave it out. */
		now: z.number().int().nonnegative().optional(),
		/**
		 * How this conversation has grown, counted by the host so a reload
		 * keeps it (SPEC.md section 10.8); older hosts leave it out.
		 */
		growth: ChatGrowthCounts.optional(),
	}),
	/** A `!` shell command: sent when it starts and again, same id, when it ends. */
	z.object({ type: z.literal("shell"), ...Envelope, ...ShellCommandFields }),
	/**
	 * The models Claude Code offers this account; sent on attach, before the
	 * settings, once the host has read them.
	 */
	z.object({
		type: z.literal("models"),
		...Envelope,
		models: z.array(ChatModelInfo).max(MAX_CHAT_MODELS),
	}),
	/** Every session rule now in force; sent on attach and on each change. */
	z.object({
		type: z.literal("rules"),
		...Envelope,
		rules: z.array(ChatSessionRule),
	}),
]);
export type ChatServerEvent = z.infer<typeof ChatServerEvent>;

/** Answers and notes are keyed by the question text, as Claude expects. */
const AnswerMap = z.record(z.string(), z.string());

export const PermissionAnswerMessage = z
	.object({
		type: z.literal("permission.answer"),
		id: z.string().min(1),
		optionId: z.string().min(1),
		/** Why the student denied, or what to plan instead; sent only when typed. */
		message: z.string().min(1).max(MAX_CHAT_ANSWER_MESSAGE_CHARS).optional(),
		/** Ignored: the host derives a plan's mode from optionId. Kept so older browsers still parse. */
		mode: z.enum(["acceptEdits", "default"]).optional(),
		/** The typed confirmation a destructive assistant card asks for. */
		confirmation: z.string().max(200).optional(),
	})
	.strict();

export const ChatClientMessage = z.discriminatedUnion("type", [
	z
		.object({
			type: z.literal("send"),
			text: z.string().max(MAX_CHAT_TEXT_CHARS),
			attachments: Attachments,
		})
		.strict(),
	PermissionAnswerMessage,
	z
		.object({
			type: z.literal("question.answer"),
			id: z.string().min(1),
			answers: AnswerMap,
			notes: AnswerMap.optional(),
		})
		.strict(),
	z.object({ type: z.literal("interrupt") }).strict(),
	SideAskMessage,
	SideStopMessage,
	SideEndMessage,
	z
		.object({
			type: z.literal("rule.revoke"),
			rule: z.string().min(1).max(MAX_CHAT_RULE_CHARS),
		})
		.strict(),
	z
		.object({
			type: z.literal("set"),
			model: ChatModel.optional(),
			effort: ChatEffort.optional(),
			mode: ChatPermissionMode.optional(),
		})
		.strict(),
	/**
	 * Watch the subagent an Agent tool call started, read-only. One watch per
	 * attachment: a new one replaces the last.
	 */
	z.object({ type: z.literal("subagent.watch"), toolUseId: ToolUseId }).strict(),
	z.object({ type: z.literal("subagent.unwatch"), toolUseId: ToolUseId }).strict(),
	/** Swap in the other agent, handing it this conversation. */
	z.object({ type: z.literal("agent.switch"), agent: CodingAgent }).strict(),
	/** Ask the agent again whether the student is signed in; a `signIn` event answers. */
	z.object({ type: z.literal("signIn.check") }).strict(),
	/** Ask the agent for a handoff note, as `/handoff` does (SPEC.md §10.8). */
	z.object({ type: z.literal("handoff.start") }).strict(),
	/** Start the fresh conversation from the note under review. */
	z.object({ type: z.literal("handoff.continue"), id: z.uuid() }).strict(),
	/** Replace the note under review, rewriting its file. */
	z
		.object({
			type: z.literal("handoff.edit"),
			id: z.uuid(),
			markdown: HandoffNoteText,
		})
		.strict(),
	/** Keep the current conversation; the saved note stays. */
	z.object({ type: z.literal("handoff.cancel"), id: z.uuid() }).strict(),
	/**
	 * Start the fresh conversation from an automatic note, named by its
	 * notice, as Continue does; `text` is then sent as its second message.
	 */
	z
		.object({
			type: z.literal("handoff.auto.continue"),
			id: z.uuid(),
			text: z.string().min(1).max(MAX_CHAT_TEXT_CHARS).optional(),
			attachments: Attachments.optional(),
		})
		.strict(),
	/** Copy an automatic note's first message, named by its notice; `handoff.prompt` answers. */
	z.object({ type: z.literal("handoff.auto.copy"), id: z.uuid() }).strict(),
	/** Send a failed fresh start's first message again, naming its divider. */
	z.object({ type: z.literal("handoff.resend"), id: z.uuid() }).strict(),
	/** Retitle the conversation; the host cleans the title (ADR 0074). */
	z
		.object({
			type: z.literal("rename"),
			title: z.string().min(1).max(MAX_AGENT_TITLE_CHARS),
		})
		.strict(),
]);
export type ChatClientMessage = z.infer<typeof ChatClientMessage>;

/**
 * A message that starts with `!` is a shell command, not a prompt (SPEC.md
 * §10.8). A lone `!` is not one: there is nothing to run. The composer and
 * the chat host share this rule.
 */
export function shellCommandText(text: string): string {
	const trimmed = text.trimStart();
	return (trimmed.startsWith("!") ? trimmed.slice(1) : trimmed).trim();
}

export function isShellCommand(text: string): boolean {
	return text.trimStart().startsWith("!") && shellCommandText(text) !== "";
}
