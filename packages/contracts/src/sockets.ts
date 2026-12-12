import { z } from "zod";
import { AgentErrorCode } from "./agent.js";
import {
	CodingAgentTerminal,
	MAX_CODING_AGENT_TERMINALS,
} from "./coding-agent-status.js";
import { ListeningService } from "./listening.js";
import { Workspace } from "./workspace.js";

/** How often a browser sends a heartbeat; presence must outlast it (SPEC.md §6.4). */
export const PRESENCE_HEARTBEAT_MS = 15_000;

/**
 * Messages a browser sends on the workspace WebSocket (SPEC.md §5.4, §6.4).
 * The heartbeat keeps the connection counted as present; activity is a key
 * press, click or paste by the owner, which holds off idle stop (ADR 0032).
 */
export const ClientMessage = z.discriminatedUnion("type", [
	z.object({ type: z.literal("heartbeat") }),
	z.object({ type: z.literal("activity") }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** Messages the API sends on the workspace WebSocket (SPEC.md §6.4). */
export const ServerMessage = z.discriminatedUnion("type", [
	z.object({ type: z.literal("workspace"), workspace: Workspace }),
	// What is listening inside the workspace right now, for the Preview tab
	// (BROWSER-HANDLING.md §11.1, §17).
	z.object({
		type: z.literal("listening-services"),
		services: z.array(ListeningService),
	}),
	// A project's layout changed; the owner's other browsers reload it when
	// their version is older (ADR 0063). Sent to the owner's sockets only.
	z.object({
		type: z.literal("layout"),
		projectId: z.string().uuid(),
		version: z.number().int().nonnegative(),
	}),
	// The whole list of agent states for the workspace's terminals, resent on
	// every change. Sent to the owner's sockets only.
	z.object({
		type: z.literal("coding-agents"),
		terminals: z.array(CodingAgentTerminal).max(MAX_CODING_AGENT_TERMINALS),
	}),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/**
 * Messages a browser sends on the terminal WebSocket (SPEC.md §9.1, §9.5).
 * Terminal output travels the other way as raw binary frames, not JSON.
 */
export const TerminalClientMessage = z.discriminatedUnion("type", [
	z.object({ type: z.literal("input"), data: z.string() }),
	z.object({
		type: z.literal("resize"),
		cols: z.number().int().min(1).max(1000),
		rows: z.number().int().min(1).max(1000),
	}),
]);
export type TerminalClientMessage = z.infer<typeof TerminalClientMessage>;

/**
 * Error codes carried on the terminal WebSocket: every agent code (SPEC.md
 * §27) plus `BAD_FRAME`, which describes the frame rather than the terminal
 * and so has no HTTP equivalent.
 */
export const TerminalErrorCode = z.union([AgentErrorCode, z.literal("BAD_FRAME")]);
export type TerminalErrorCode = z.infer<typeof TerminalErrorCode>;

/** Why a terminal vanished: the terminals unit ran out of memory, or restarted. */
export const TerminalGoneReason = z.enum(["out_of_memory", "restarted"]);
export type TerminalGoneReason = z.infer<typeof TerminalGoneReason>;

/**
 * Text messages the API sends on the terminal WebSocket (SPEC.md §9.2, §27).
 */
export const TerminalServerMessage = z.discriminatedUnion("type", [
	// `serverGone` is the agent's word that the tmux server itself died, as
	// when the terminals unit stops; absent or false is an ordinary exit.
	z.object({ type: z.literal("exit"), serverGone: z.boolean().optional() }),
	// The terminal's directory, resent by the agent whenever it changes.
	z.object({ type: z.literal("cwd"), path: z.string().min(1) }),
	// Whether a full-screen program such as nano holds the terminal, resent by
	// the agent whenever it changes. The browser sends arrow keys rather than
	// scrolling its own buffer while it does (SPEC.md §9.1).
	z.object({ type: z.literal("screen"), alternate: z.boolean() }),
	// The pane's history was erased, as `clear` does; the browser drops its
	// scrollback too (SPEC.md §9.7).
	z.object({ type: z.literal("clear") }),
	// Which agent code is running, sent on every attach; a change while the
	// page is open means the agent was upgraded and restarted.
	z.object({ type: z.literal("agent"), build: z.string().min(1) }),
	// The pane's size, sent to live help attachments only, which fix their
	// terminal to it rather than resize the student's (ADR 0063).
	z.object({
		type: z.literal("size"),
		cols: z.number().int().min(1).max(1000),
		rows: z.number().int().min(1).max(1000),
	}),
	z.object({
		type: z.literal("error"),
		code: TerminalErrorCode,
		// Why a terminal's session is gone, when the terminals unit's last
		// stop explains it; `at` is that stop's time (SPEC.md §9.7).
		reason: TerminalGoneReason.optional(),
		at: z.string().optional(),
	}),
]);
export type TerminalServerMessage = z.infer<typeof TerminalServerMessage>;
