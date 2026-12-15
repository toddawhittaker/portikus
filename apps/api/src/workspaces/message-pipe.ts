import type { WebSocket } from "@fastify/websocket";
import type { Database } from "@portikus/db";
import type { FastifyBaseLogger } from "fastify";
import type { Kysely } from "kysely";
import { startRelay } from "./socket-relay.js";
import { MAX_AGENT_FRAME_BYTES } from "./terminal-pipe.js";

/** Text a browser may send before the agent socket is open. */
const MAX_QUEUED_BYTES = 2 * 1024 * 1024;

export interface MessagePipeOptions {
	db: Kysely<Database>;
	socket: WebSocket;
	/** The agent socket to relay to, and its authorization header. */
	url: string;
	authHeader: string;
	workspaceId: string;
	sessionToken: string | null;
	log: FastifyBaseLogger;
	/** The largest frame accepted from the agent, which is student-controlled (SPEC.md §24.1). */
	maxAgentFrameBytes: number;
	/** How long the agent may take to answer the upgrade; 5 s when not given. */
	handshakeTimeoutMs?: number;
	/**
	 * Whether frames the browser sends travel to the agent. When false they are
	 * dropped, so a hostile page cannot reach the agent through this socket
	 * (SPEC.md §24.6).
	 */
	forwardBrowserFrames: boolean;
	/**
	 * The reason the browser hears when the agent closes. It gets the agent's
	 * own reason to compare against a fixed list; it must never return that
	 * text unchecked (SPEC.md §24.1).
	 */
	closeReason: (safeCode: number, agentReason: string) => string;
	/** What the browser hears when the agent answers the upgrade with a 404; none means a plain failure. */
	missingRoute?: { code: number; reason: string };
	/** What the browser hears when the agent sends a frame over the cap; none means a plain failure. */
	oversizedFrame?: { code: number; reason: string };
	/** The log message for an agent socket error. */
	failureMessage: string;
}

/**
 * Relay text frames both ways between one browser socket and one agent
 * socket, one message per frame. No frame is ever read or changed, and the
 * close reasons the browser hears are fixed strings of ours (SPEC.md §13.6,
 * §24.1). The browser-to-API size limit is the global WebSocket one.
 */
export async function pipeMessages(options: MessagePipeOptions): Promise<void> {
	const relay = startRelay({
		db: options.db,
		socket: options.socket,
		url: options.url,
		authHeader: options.authHeader,
		sessionToken: options.sessionToken,
		log: options.log,
		maxAgentFrameBytes: options.maxAgentFrameBytes,
		handshakeTimeoutMs: options.handshakeTimeoutMs,
		maxQueuedBytes: MAX_QUEUED_BYTES,
		queueFullReason: "too much input before the server was ready",
		// The agent is told only that the browser went away, never the browser's
		// own reason bytes (SPEC.md §24.1).
		endedReason: "browser closed",
		browserClosedReason: () => "browser closed",
		checkSessionOnInput: false,
		browserFrame: (data, isBinary, { endBrowser }) => {
			if (!options.forwardBrowserFrames) return null;
			if (isBinary) {
				endBrowser(1003, "text frames only");
				return null;
			}
			return data.toString();
		},
		agentFrame: (data, isBinary) => (isBinary ? null : data.toString()),
		closeReason: options.closeReason,
		// An agent from before code help has no route and answers 404; the
		// browser is told the server is unavailable.
		answersRefusedUpgrade: true,
		missingRoute: options.missingRoute,
		oversizedFrame: options.oversizedFrame,
		failureMessage: options.failureMessage,
		logFields: { workspaceId: options.workspaceId },
	});
	await relay.done;
}

export type OneWayPipeOptions = Omit<
	MessagePipeOptions,
	"forwardBrowserFrames" | "maxAgentFrameBytes" | "missingRoute" | "oversizedFrame"
>;

/**
 * Forward frames from one agent socket to one browser socket. Nothing travels
 * the other way: a frame the browser sends is dropped, so a hostile page
 * cannot reach the agent through this socket (SPEC.md §24.6).
 */
export function pipeOneWay(options: OneWayPipeOptions): Promise<void> {
	return pipeMessages({
		...options,
		forwardBrowserFrames: false,
		maxAgentFrameBytes: MAX_AGENT_FRAME_BYTES,
	});
}
