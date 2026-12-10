import {
	CloseCode,
	type CodingAgentTerminal,
	type ListeningService,
	type Workspace,
} from "@portikus/contracts";
import { ServerMessage } from "@portikus/events";
import { useCallback, useEffect, useRef, useState } from "react";
import { sessionEnded } from "./api/sessionEnded.js";
import { wsUrl } from "./api/ws.js";
import { announceLayout } from "./layout/announcements.js";

const HEARTBEAT_MS = 15_000;
/** Activity is reported at most this often (ADR 0032). */
export const ACTIVITY_MS = 60_000;
/** What counts as the student doing something on purpose (ADR 0032). */
const ACTIVITY_EVENTS = ["keydown", "pointerdown", "paste"] as const;
const RECONNECT_MS = 3_000;
const MAX_RECONNECT_MS = 60_000;

function socketUrl(workspaceId: string): string {
	return wsUrl(`/workspaces/${workspaceId}/ws`);
}

/**
 * Takes each `coding-agents` list as it arrives. `initial` is true for the
 * connection's first list, which is a baseline and not news.
 */
export type CodingAgentsHandler = (
	terminals: CodingAgentTerminal[],
	initial: boolean,
) => void;

export interface WorkspaceSocket {
	/** The last `workspace` message the server sent, or null before the first. */
	workspace: Workspace | null;
	/**
	 * The ports listening inside the workspace as of the last
	 * `listening-services` message, or null before the first (SPEC.md §18.2).
	 */
	listening: ListeningService[] | null;
	/**
	 * True once the server has said there is no such workspace for this person, which
	 * also stops the reconnecting. Another person's workspace and an unknown id look
	 * the same (SPEC.md §5.2).
	 */
	notFound: boolean;
	/** Drop the socket and connect again now, without waiting for the backoff. */
	reconnect: () => void;
	/** Report activity now, as Keep working does (ADR 0032). */
	sendActivity: () => void;
}

/**
 * Keeps a WebSocket open to one workspace. The connection is what the server
 * counts as presence (SPEC.md §6.4), so it stays open for as long as the
 * page is on a workspace screen.
 */
export function useWorkspaceSocket(
	workspaceId: string | null,
	onCodingAgents?: CodingAgentsHandler,
): WorkspaceSocket {
	const [workspace, setWorkspace] = useState<Workspace | null>(null);
	const [listening, setListening] = useState<ListeningService[] | null>(null);
	const [notFound, setNotFound] = useState(false);
	const [attempt, setAttempt] = useState(0);

	const reconnect = useCallback(() => setAttempt((value) => value + 1), []);
	const current = useRef<WebSocket | null>(null);
	// Lists go straight to the handler from the socket, so none is lost to a render that batches two.
	const agentsHandler = useRef(onCodingAgents);
	agentsHandler.current = onCodingAgents;
	const lastActivity = useRef(0);

	const sendActivity = useCallback(() => {
		const socket = current.current;
		if (socket?.readyState !== WebSocket.OPEN) return;
		socket.send(JSON.stringify({ type: "activity" }));
		lastActivity.current = Date.now();
	}, []);

	// A key press, click or paste anywhere in the page is activity; the
	// terminal's own traffic is not, so programs never count (ADR 0032).
	useEffect(() => {
		if (!workspaceId) return;
		function onActivity() {
			if (Date.now() - lastActivity.current >= ACTIVITY_MS) sendActivity();
		}
		for (const name of ACTIVITY_EVENTS) {
			document.addEventListener(name, onActivity, { capture: true });
		}
		return () => {
			for (const name of ACTIVITY_EVENTS) {
				document.removeEventListener(name, onActivity, { capture: true });
			}
		};
	}, [workspaceId, sendActivity]);

	// `attempt` is never read in the body on purpose: bumping it is what
	// reconnect() does, and re-running the effect is how the socket is replaced.
	// biome-ignore lint/correctness/useExhaustiveDependencies: restart trigger
	useEffect(() => {
		setNotFound(false);
		if (!workspaceId) {
			setWorkspace(null);
			setListening(null);
			return;
		}

		let stopped = false;
		let socket: WebSocket | null = null;
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let backoffMs = RECONNECT_MS;

		function connect(id: string) {
			if (stopped) return;
			const next = new WebSocket(socketUrl(id));
			socket = next;
			current.current = next;
			let opened = false;
			let gotAgents = false;

			next.onopen = () => {
				opened = true;
				backoffMs = RECONNECT_MS;
				heartbeat = setInterval(() => {
					if (next.readyState === WebSocket.OPEN) {
						next.send(JSON.stringify({ type: "heartbeat" }));
					}
				}, HEARTBEAT_MS);
			};

			next.onmessage = (event: MessageEvent) => {
				let parsed: ReturnType<typeof ServerMessage.safeParse>;
				try {
					parsed = ServerMessage.safeParse(JSON.parse(String(event.data)));
				} catch {
					return;
				}
				// Anything that is not a message we understand is ignored.
				if (!parsed.success) return;
				const message = parsed.data;
				if (message.type === "workspace") setWorkspace(message.workspace);
				if (message.type === "listening-services") setListening(message.services);
				if (message.type === "coding-agents") {
					agentsHandler.current?.(message.terminals, !gotAgents);
					gotAgents = true;
				}
				if (message.type === "layout") {
					announceLayout(id, message.projectId, message.version);
				}
			};

			next.onclose = (event: CloseEvent) => {
				if (heartbeat !== undefined) clearInterval(heartbeat);
				if (stopped) return;
				if (event.code === CloseCode.SESSION_ENDED) {
					sessionEnded();
					return;
				}
				if (!opened) {
					// The upgrade was refused, and a browser cannot see why. Ask the
					// workspace itself: 401 means the session is gone, 404 that there
					// is no such workspace for this person, so retrying is pointless.
					// Anything else may pass, so back off rather than hammer the server.
					const wait = backoffMs;
					backoffMs = Math.min(backoffMs * 2, MAX_RECONNECT_MS);
					void fetch(`/workspaces/${id}`, { credentials: "same-origin" })
						.then((response) => {
							if (stopped) return;
							if (response.status === 401) {
								sessionEnded();
								return;
							}
							if (response.status === 404) {
								setNotFound(true);
								return;
							}
							retry = setTimeout(() => connect(id), wait);
						})
						.catch(() => {
							if (!stopped) retry = setTimeout(() => connect(id), wait);
						});
					return;
				}
				retry = setTimeout(() => connect(id), RECONNECT_MS);
			};
		}

		connect(workspaceId);

		return () => {
			stopped = true;
			if (heartbeat !== undefined) clearInterval(heartbeat);
			if (retry !== undefined) clearTimeout(retry);
			socket?.close();
		};
	}, [workspaceId, attempt]);

	return { workspace, listening, notFound, reconnect, sendActivity };
}
