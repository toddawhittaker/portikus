import { z } from "zod";
import { CloneUrl, MAX_PROJECT_NAME_LENGTH, ProjectSlug } from "./project.js";
import { TerminalTheme, Timezone } from "./settings.js";
import { CodingAgent, TerminalId, TerminalKind } from "./terminal.js";

/** Response body for `GET /health` on the workspace agent (SPEC.md §26; STACK.md §10). */
export const AgentHealthResponse = z.object({
	ok: z.literal(true),
});
export type AgentHealthResponse = z.infer<typeof AgentHealthResponse>;

/**
 * A terminal as the agent knows it: the tmux session and how many browser
 * attachments it currently has (SPEC.md §9.5, §26).
 */
export const AgentTerminal = z.object({
	id: TerminalId,
	cwd: z.string().min(1),
	attachments: z.number().int().nonnegative(),
});
export type AgentTerminal = z.infer<typeof AgentTerminal>;

/** Response body for `GET /terminals` on the agent (SPEC.md §26). */
export const AgentTerminalList = z.object({
	terminals: z.array(AgentTerminal),
});
export type AgentTerminalList = z.infer<typeof AgentTerminalList>;

/**
 * Request body for `POST /terminals` on the agent (SPEC.md §9.3, §9.4).
 * The control plane mints the id, so the agent never invents one.
 */
const InstitutionalEnv = z
	.object({
		ANTHROPIC_API_KEY: z.string().min(1).optional(),
		OPENAI_API_KEY: z.string().min(1).optional(),
	})
	.strict();

export const AgentCreateTerminalRequest = z
	.object({
		id: TerminalId,
		cwd: z.string().min(1),
		/**
		 * The terminal's colour scheme. The agent turns it into
		 * COLORFGBG in the shell's environment so a program that auto-detects,
		 * such as Claude Code, picks a matching theme.
		 */
		theme: TerminalTheme,
		/**
		 * The owner's timezone. The agent sets TZ in the shell's
		 * environment, so a terminal opened after the setting changed reads the
		 * new zone without waiting for a workspace restart.
		 */
		timezone: Timezone,
		/**
		 * Present when a launcher is starting Claude or Codex (SPEC.md §10.2).
		 * There is no command string: the agent picks the CLI.
		 */
		agent: CodingAgent.optional(),
		/** `chat` starts the chat host instead of the CLI; absent means a terminal. */
		kind: TerminalKind.optional(),
		/**
		 * Institution-provided keys for this process only (SPEC.md §10.6,
		 * §24.8). No other environment variable is accepted.
		 */
		institutionalEnv: InstitutionalEnv.optional(),
		/** The Claude session id the chat host resumes (SPEC.md §10.8). */
		resumeChatOf: TerminalId.optional(),
	})
	.strict()
	.refine((body) => body.resumeChatOf === undefined || body.kind === "chat", {
		message: "Only a chat can resume a chat",
		path: ["resumeChatOf"],
	});
export type AgentCreateTerminalRequest = z.infer<typeof AgentCreateTerminalRequest>;

/**
 * Body of `POST /terminals/:id/chat-agent`: run the other coding agent in
 * this chat tab, handed the conversation so far (SPEC.md §10.8). The keys
 * are the new agent's only, as at create. `previousInstitutionalEnv` is
 * the running agent's own key, used only to start that agent again when
 * the new one cannot start.
 */
export const AgentSwitchChatRequest = z
	.object({
		agent: CodingAgent,
		institutionalEnv: InstitutionalEnv.optional(),
		previousInstitutionalEnv: InstitutionalEnv.optional(),
	})
	.strict();
export type AgentSwitchChatRequest = z.infer<typeof AgentSwitchChatRequest>;

/**
 * Reply from `POST /terminals` on the agent (SPEC.md §10.9). Both ids are
 * null when the project had nothing to record. Any other field the agent
 * still sends is ignored by the caller, which reads only these two.
 */
export const AgentCreateTerminalResponse = z.object({
	baselineObjectId: z.string().nullable(),
	baselineHead: z.string().nullable(),
});
export type AgentCreateTerminalResponse = z.infer<typeof AgentCreateTerminalResponse>;

/**
 * A project directory as the agent sees it under `~/projects`
 * (SPEC.md §7.1; the agent owns the filesystem, STACK.md §10).
 */
export const AgentProject = z.object({
	slug: ProjectSlug,
	isGitRepo: z.boolean(),
	/**
	 * A stable identity for the directory itself: its inode number, as a
	 * decimal string. `mv` keeps it, so a project renamed in the shell can be
	 * reconnected to its old row rather than becoming a new one.
	 * Optional because an older agent does not report it.
	 */
	directoryId: z.string().min(1).max(32).optional(),
	/** After a clone: the name the repository gives itself, if any. */
	suggestedName: z.string().min(1).max(MAX_PROJECT_NAME_LENGTH).optional(),
});
export type AgentProject = z.infer<typeof AgentProject>;

/**
 * The header a project-scoped agent request uses to name the directory
 * identity it expects, in the form `directoryId` takes (SPEC.md §7.6).
 */
export const DIRECTORY_ID_HEADER = "x-portikus-directory-id";

/** Response body for `GET /projects` on the agent. */
export const AgentProjectList = z.object({
	projects: z.array(AgentProject),
});
export type AgentProjectList = z.infer<typeof AgentProjectList>;

/**
 * Request body for `POST /projects` on the agent (SPEC.md §7.2). The
 * control plane derives the slug, so the agent never invents one.
 */
export const AgentCreateProjectRequest = z
	.object({
		slug: ProjectSlug,
		source: z.enum(["new", "clone", "template"]),
		url: CloneUrl.optional(),
		gitInit: z.boolean(),
	})
	.strict();
export type AgentCreateProjectRequest = z.infer<typeof AgentCreateProjectRequest>;

/** Request body for `POST /projects/:slug/rename` (SPEC.md §7.3). */
export const AgentRenameProjectRequest = z
	.object({
		to: ProjectSlug,
	})
	.strict();
export type AgentRenameProjectRequest = z.infer<typeof AgentRenameProjectRequest>;

/** Request body for `POST /projects/:slug/duplicate` (SPEC.md §7.3). */
export const AgentDuplicateProjectRequest = z
	.object({
		to: ProjectSlug,
	})
	.strict();
export type AgentDuplicateProjectRequest = z.infer<typeof AgentDuplicateProjectRequest>;

/**
 * Response body for `GET /terminals/last-exit` on the agent: how the
 * terminals unit last stopped, or null when there is no record (SPEC.md §9.7).
 */
export const AgentTerminalsExit = z.object({
	exit: z
		.object({
			result: z.string().min(1).max(64),
			at: z.string().datetime(),
		})
		.nullable(),
});
export type AgentTerminalsExit = z.infer<typeof AgentTerminalsExit>;

/** Error codes returned by the workspace agent (SPEC.md §27; STACK.md §10). */
export const AgentErrorCode = z.enum([
	"BAD_REQUEST",
	"UNAUTHORIZED",
	"TERMINAL_NOT_FOUND",
	"TERMINAL_EXISTS",
	"TERMINAL_LIMIT",
	"ATTACHMENT_LIMIT",
	// A chat that cannot switch agents now, such as mid-reply (SPEC.md §10.8).
	"CHAT_BUSY",
	// A swap to the agent the chat already runs (SPEC.md §10.8).
	"CHAT_SAME_AGENT",
	// A chat that did not prepare a swap in time (SPEC.md §10.8).
	"CHAT_SWITCH_TIMEOUT",
	"INVALID_CWD",
	"TMUX_FAILED",
	"INTERNAL",
	"PROJECT_EXISTS",
	"PROJECT_NOT_FOUND",
	"INVALID_SLUG",
	"INVALID_URL",
	// A clone, template or Git init that failed, sorted from Git's own
	// output, which never leaves the agent (SPEC.md §7.6, §24.8). A failure
	// that fits none of these stays GIT_FAILED; a full disk is STORAGE_FULL.
	"GIT_AUTH_REQUIRED",
	"GIT_REPO_NOT_FOUND",
	"GIT_UNREACHABLE",
	"GIT_TIMED_OUT",
	"GIT_OUTPUT_TOO_LARGE",
	"GIT_FAILED",
	// A project duplicate whose copy failed; cp's output never leaves the
	// agent (SPEC.md §7.3, §24.8). A full disk is STORAGE_FULL.
	"COPY_FAILED",
	"PATH_INVALID",
	"FILE_NOT_FOUND",
	"FILE_EXISTS",
	// A move whose target is a folder: nothing may replace it (SPEC.md §11.2).
	"DIRECTORY_EXISTS",
	"FILE_CHANGED",
	"FILE_TOO_LARGE",
	"NOT_A_DIRECTORY",
	"SEARCH_FAILED",
	// A regular expression ripgrep cannot compile (SPEC.md §11.5).
	"PATTERN_INVALID",
	"WATCH_FAILED",
	"EVENT_SOCKET_LIMIT",
	"CHECK_NOT_FOUND",
	"CHECK_RUNNING",
	"CHECK_NOT_RUNNING",
	"LISTENER_NOT_FOUND",
	"LISTENER_IS_SYSTEM",
	"STOP_FAILED",
	// Loopback forwards (BROWSER-HANDLING.md §11.1).
	"FORWARD_UNAVAILABLE",
	"FORWARD_NOT_LOOPBACK",
	"FORWARD_PORT_IN_USE",
	"FORWARD_FAILED",
	"FORWARD_NOT_FOUND",
	// Stopping one process (SPEC.md §18.3).
	"PROCESS_NOT_FOUND",
	"PROCESS_CHANGED",
	"PROCESS_PROTECTED",
	// Recovery points (SPEC.md §15, ADR 0020).
	"BUSY",
	"STORAGE_FULL",
	"RECOVERY_POINT_INVALID",
	"RESTORE_INCOMPLETE",
	"ROLLBACK_COPY_EXISTS",
	"RECOVERY_READ_TIMEOUT",
	// A zip that is damaged, locked, or unsafe to extract.
	"ARCHIVE_INVALID",
]);
export type AgentErrorCode = z.infer<typeof AgentErrorCode>;

/**
 * The agent messages the API relays as is, because the agent writes them
 * itself: the student asked for a ref that names no commit, or compared a
 * file in a project that is not a Git repository. Every other agent message
 * is replaced by fixed wording, since it can carry text the workspace wrote
 * (SPEC.md §24.8).
 */
export const UNKNOWN_REF_MESSAGE = "That Git ref does not name a commit.";
export const NOT_A_REPOSITORY_MESSAGE = "This project is not a Git repository.";

/**
 * Standard error response from the workspace agent (SPEC.md §27). The agent is
 * untrusted (SPEC.md §24.1), so an over-long message makes the reply unusable.
 */
export const AgentError = z.object({
	error: z.object({
		code: AgentErrorCode,
		message: z.string().max(500),
	}),
});
export type AgentError = z.infer<typeof AgentError>;
