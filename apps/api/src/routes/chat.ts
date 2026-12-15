import type { WebSocket } from "@fastify/websocket";
import {
	CloseCode,
	MAX_ATTACHMENTS_PER_TERMINAL,
	MAX_CHAT_SERVER_FRAME_BYTES,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { agentClientFor } from "../agent-client.js";
import type { ServerDeps } from "../deps.js";
import { TerminalParam } from "../http.js";
import { pipeMessages } from "../workspaces/message-pipe.js";
import { createPendingWork, workspaceUpgradeGuard } from "../workspaces/presence.js";
import { holdPresence, type PresenceHold } from "../workspaces/presence-hold.js";
import { createSocketSlots } from "../workspaces/socket-slots.js";
import { terminalSockets } from "../workspaces/terminal-sockets.js";

/** Browser attachments per chat tab, as for a terminal (SPEC.md §9.7). */
const chatAttachments = createSocketSlots(MAX_ATTACHMENTS_PER_TERMINAL);

/**
 * The workspace agent holds a chat attach for up to 10 s while a swapped-in
 * host starts listening (SPEC.md §10.8), so the relay waits longer than that.
 */
const CHAT_HANDSHAKE_TIMEOUT_MS = 12_000;

/** The browser hears these words, never the agent's own reason bytes (SPEC.md §24.1). */
function browserCloseReason(code: number): string {
	if (code === CloseCode.NOT_FOUND) return "chat not found";
	if (code === 1009) return "frame too large";
	return "chat closed";
}

/**
 * The browser end of the chat relay (SPEC.md §9.7, §24.1). Only the
 * workspace's owner may open it: not an administrator, an instructor, a
 * share viewer or a live-help helper. Frames travel both ways unread,
 * unlogged and unstored (STACK.md §15, ADR 0012).
 */
export function registerChatSocket(
	app: FastifyInstance,
	{ db, config }: ServerDeps,
): void {
	const { track, drain } = createPendingWork();

	app.get(
		"/workspaces/:id/terminals/:tid/chat",
		{
			websocket: true,
			// A HEAD twin would reach the socket handler and crash.
			exposeHeadRoute: false,
			preHandler: [
				workspaceUpgradeGuard(db, config, { ownerOnly: true }),
				// A wrong terminal is refused before the upgrade, like the other sockets.
				async (request, reply) => {
					const params = TerminalParam.safeParse(request.params);
					const terminal = params.success
						? await db
								.selectFrom("terminals")
								.select("kind")
								.where("id", "=", params.data.tid)
								.where("workspace_id", "=", params.data.id)
								.where("ended_at", "is", null)
								.executeTakeFirst()
						: undefined;
					if (terminal?.kind !== "chat") {
						return reply
							.status(404)
							.send({ code: "TERMINAL_NOT_FOUND", message: "Terminal not found" });
					}
				},
			],
		},
		async (socket: WebSocket, request: FastifyRequest) => {
			// Hold incoming frames until the pipe's listeners are attached.
			socket.pause();
			const params = TerminalParam.safeParse(request.params);
			const workspace = request.workspaceRow ?? null;
			const agent = workspace ? agentClientFor(workspace, config.AGENT_PORT) : null;
			if (!params.success || !workspace || !agent) {
				socket.close(1011, "agent unavailable");
				socket.resume();
				return;
			}
			const { id: workspaceId, tid: terminalId } = params.data;

			// The guard is owner-only, so the owner is the user on this socket.
			const userId = workspace.owner_user_id;
			if (!terminalSockets.take(userId)) {
				socket.close(CloseCode.TOO_MANY_SOCKETS, "too many connections");
				socket.resume();
				return;
			}
			if (!chatAttachments.take(terminalId)) {
				terminalSockets.release(userId);
				socket.close(CloseCode.TOO_MANY_SOCKETS, "too many connections");
				socket.resume();
				return;
			}
			const release = () => {
				terminalSockets.release(userId);
				chatAttachments.release(terminalId);
			};

			let presence: PresenceHold;
			try {
				presence = await holdPresence(db, workspaceId, request.log);
			} catch (error) {
				release();
				throw error;
			}

			if (socket.readyState !== socket.OPEN) {
				// The browser gave up while we were writing presence.
				release();
				track(presence.release());
				socket.resume();
				return;
			}

			track(
				pipeMessages({
					db,
					socket,
					url: agent.chatUrl(terminalId),
					authHeader: agent.authHeader(),
					workspaceId,
					log: request.log,
					sessionToken: request.sessionToken,
					maxAgentFrameBytes: MAX_CHAT_SERVER_FRAME_BYTES,
					handshakeTimeoutMs: CHAT_HANDSHAKE_TIMEOUT_MS,
					forwardBrowserFrames: true,
					closeReason: browserCloseReason,
					missingRoute: { code: CloseCode.NOT_FOUND, reason: "chat not found" },
					oversizedFrame: { code: 1009, reason: "frame too large" },
					failureMessage: "chat agent socket failed",
				}).finally(() => {
					release();
					track(presence.release());
				}),
			);
			socket.resume();
		},
	);

	app.addHook("onClose", drain);
}
