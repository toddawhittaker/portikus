import type { WebSocket } from "@fastify/websocket";
import { sessionGate } from "@portikus/auth";
import {
	ClientMessage,
	CloseCode,
	type ListeningService,
	type ServerMessage,
	type Workspace,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { recordActivity } from "../activity.js";
import type { ServerDeps } from "../deps.js";
import type { ListeningRegistry } from "../preview/registry.js";
import { loadOpenSession } from "../sessions/rotate.js";
import { withProjects } from "../workspaces/coding-agents.js";
import {
	createPendingWork,
	touchPresence,
	workspaceUpgradeGuard,
} from "../workspaces/presence.js";
import { holdPresence, type PresenceHold } from "../workspaces/presence-hold.js";
import { createSocketSlots } from "../workspaces/socket-slots.js";
import { createStatusSender, type StatusSender } from "../workspaces/status-sender.js";
import { layoutMessage, type WorkspaceHub } from "../workspaces/workspace-hub.js";
import { workspaceView } from "../workspaces/workspace-view.js";

/**
 * Event sockets one user may hold across all workspaces: well above several
 * tabs on a few workspaces, and a ceiling on what one account can pin
 * (SPEC.md section 24.13).
 */
export const MAX_WORKSPACE_SOCKETS_PER_USER = 32;

/** How often the watcher polls for workspace changes. */
const POLL_INTERVAL_MS = 1000;

/**
 * Frames one socket may have parsed in any second; the rest are dropped
 * unread, so a flood costs no parsing or database work (SPEC.md §24.2). The
 * browser sends a heartbeat a minute and at most a few activity reports.
 */
export const MAX_MESSAGES_PER_SECOND = 20;

interface Subscriber {
	socket: WebSocket;
	status: StatusSender;
	/** Gives back the owner's presence row; does nothing for an administrator. */
	releasePresence: () => Promise<void>;
	sessionToken: string | null;
	/** Opened as the workspace's owner; any other viewer is an administrator. */
	owner: boolean;
}

interface Watcher {
	sockets: Set<Subscriber>;
	interval: NodeJS.Timeout;
	signature: string;
}

/**
 * Every field of the view except the times that move on their own, so any
 * other change (a relabel, a new image, an error message) pushes at once.
 */
export function signatureOf(workspace: Workspace): string {
	const { lastActivityAt, lastActiveConnectionAt, updatedAt, ...rest } = workspace;
	return JSON.stringify(rest);
}

/** A browser frame as a client message, or null for one to ignore. */
function parseFrame(raw: Buffer | string): ClientMessage | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.toString());
	} catch {
		return null;
	}
	const message = ClientMessage.safeParse(parsed);
	return message.success ? message.data : null;
}

/** True while a frame fits the budget: at most `limit` in any one second. */
function messageBudget(limit: number): () => boolean {
	const accepted: number[] = [];
	return () => {
		const now = performance.now();
		while (accepted.length > 0 && now - (accepted[0] ?? 0) >= 1000) accepted.shift();
		if (accepted.length >= limit) return false;
		accepted.push(now);
		return true;
	};
}

/**
 * A trigger for `work` that keeps one run going at a time and at most one
 * more waiting. Triggers during a run fold into the waiting one, which reads
 * the newest state when it starts, so a slow database cannot make work pile up.
 */
function oneAtATime(
	track: (work: Promise<unknown>) => void,
	work: () => Promise<void>,
): () => void {
	let running = false;
	let waiting = false;

	async function drain(): Promise<void> {
		running = true;
		try {
			do {
				waiting = false;
				await work();
			} while (waiting);
		} finally {
			running = false;
		}
	}

	return () => {
		if (running) {
			waiting = true;
			return;
		}
		track(drain());
	};
}

/**
 * The authenticated workspace WebSocket. It is both the live view of the
 * workspace and the presence signal the worker uses (SPEC.md §5.3, §5.4, §6.4).
 */
export function registerWorkspaceSocket(
	app: FastifyInstance,
	{
		db,
		config,
		logger,
		registry,
		workspaceHub,
	}: ServerDeps & { registry: ListeningRegistry; workspaceHub: WorkspaceHub },
): void {
	const watchers = new Map<string, Watcher>();
	// Administrator sockets write no presence rows, so they are counted here.
	const adminSockets = new Map<string, number>();

	const userSockets = createSocketSlots(MAX_WORKSPACE_SOCKETS_PER_USER);

	const { track, drain } = createPendingWork();

	async function readWorkspace(id: string): Promise<Workspace | null> {
		const row = await db
			.selectFrom("workspaces")
			.selectAll()
			.where("id", "=", id)
			.executeTakeFirst();
		if (!row) return null;
		return workspaceView(db, config, row);
	}

	// Every push below goes through the socket's status sender, so a flood of
	// updates cannot pile up on a socket that never reads (SPEC.md §24.2).
	function send(status: StatusSender, workspace: Workspace): void {
		const message: ServerMessage = { type: "workspace", workspace };
		status.push("workspace", () => JSON.stringify(message));
	}

	/** What is listening inside the workspace right now (BH §11.1). */
	function sendListening(status: StatusSender, services: ListeningService[]): void {
		const message: ServerMessage = { type: "listening-services", services };
		status.push("listening-services", () => JSON.stringify(message));
	}

	/**
	 * A function that sends the workspace's current agent states to one socket.
	 * Reads run one at a time, so an older list is never queued after a newer one.
	 */
	function codingAgentsSender(
		socket: WebSocket,
		status: StatusSender,
		workspaceId: string,
	): () => void {
		return oneAtATime(track, async function sendOnce(): Promise<void> {
			try {
				if (socket.readyState !== socket.OPEN) return;
				// Null means the workspace's agent connection dropped: nothing is running.
				const terminals = await withProjects(
					db,
					workspaceId,
					registry.codingAgents(workspaceId) ?? [],
				);
				if (socket.readyState !== socket.OPEN) return;
				const message: ServerMessage = { type: "coding-agents", terminals };
				status.push("coding-agents", () => JSON.stringify(message));
			} catch (error) {
				logger.error({ err: error, workspaceId }, "coding agents send failed");
			}
		});
	}

	/** Each project's layout version, so a reconnecting browser catches up (SPEC.md §7.5). */
	async function sendLayoutVersions(
		status: StatusSender,
		workspaceId: string,
	): Promise<void> {
		const rows = await db
			.selectFrom("projects")
			.select(["id", "layout_version"])
			.where("workspace_id", "=", workspaceId)
			.execute();
		for (const row of rows) sendLayout(status, row.id, row.layout_version);
	}

	/** One project's layout version; each project is its own kind, so none is lost. */
	function sendLayout(status: StatusSender, projectId: string, version: number): void {
		status.push(`layout:${projectId}`, () => layoutMessage(projectId, version));
	}

	/**
	 * The live lists only the owner gets: command lines, pids and container
	 * names can carry secrets an administrator must not see (SPEC.md §20.2).
	 * The current list goes first, then every change while the socket lives.
	 * Answers the function that ends the subscriptions.
	 */
	async function subscribeOwner(
		socket: WebSocket,
		status: StatusSender,
		workspaceId: string,
	): Promise<() => void> {
		sendListening(status, registry.services(workspaceId));
		const unsubscribeListening = registry.subscribe(workspaceId, (services) => {
			sendListening(status, services);
		});
		// Agent states go to the owner only, like the layout version.
		// Until the agent's first frame there is no list to give; that frame
		// reaches the socket through the subscription.
		const sendAgents = codingAgentsSender(socket, status, workspaceId);
		const unsubscribeAgents = registry.subscribeCodingAgents(workspaceId, sendAgents);
		if (registry.codingAgents(workspaceId) !== null) sendAgents();
		// Join before reading, so a save in between is announced, not lost.
		socket.once(
			"close",
			workspaceHub.add(workspaceId, (projectId, version) =>
				sendLayout(status, projectId, version),
			),
		);
		await sendLayoutVersions(status, workspaceId);
		return (): void => {
			unsubscribeListening();
			unsubscribeAgents();
		};
	}

	/**
	 * The close a socket needs now, or null while it is still allowed: its
	 * session must be live, and a viewer who is not the owner must still be an
	 * administrator, read fresh each time (SPEC.md §5.3, §24.7).
	 */
	async function refusalFor(
		subscriber: Pick<Subscriber, "sessionToken" | "owner">,
	): Promise<{ code: number; reason: string } | null> {
		const { sessionToken, owner } = subscriber;
		const user = sessionToken ? await loadOpenSession(db, sessionToken) : null;
		if (!user || sessionGate(user)) {
			return { code: CloseCode.SESSION_ENDED, reason: "session revoked" };
		}
		if (!owner && user.role !== "administrator") {
			return { code: CloseCode.NOT_FOUND, reason: "workspace not found" };
		}
		return null;
	}

	/**
	 * Revocation must take effect at once, so every tick re-checks the session
	 * and role behind each open socket, before the workspace is read for the
	 * next update (SPEC.md §5.3, §24.7).
	 */
	async function dropRevoked(watcher: Watcher): Promise<void> {
		for (const subscriber of [...watcher.sockets]) {
			const refusal = await refusalFor(subscriber);
			if (!refusal) continue;
			watcher.sockets.delete(subscriber);
			subscriber.socket.close(refusal.code, refusal.reason);
			await subscriber.releasePresence();
		}
	}

	function startWatcher(workspaceId: string, signature: string): Watcher {
		async function poll(): Promise<void> {
			const watcher = watchers.get(workspaceId);
			if (!watcher) return;
			try {
				await dropRevoked(watcher);
				const workspace = await readWorkspace(workspaceId);
				if (!workspace) {
					for (const subscriber of watcher.sockets) {
						subscriber.socket.close(1001, "workspace is gone");
					}
					return;
				}
				const next = signatureOf(workspace);
				if (next === watcher.signature) return;
				watcher.signature = next;
				for (const subscriber of watcher.sockets) {
					send(subscriber.status, workspace);
				}
			} catch (error) {
				logger.error({ err: error, workspaceId }, "workspace watcher poll failed");
			}
		}

		// A slow poll is not joined by the next tick's, so polls cannot pile up.
		let polling = false;
		const interval = setInterval(() => {
			if (polling) return;
			polling = true;
			track(
				poll().finally(() => {
					polling = false;
				}),
			);
		}, POLL_INTERVAL_MS);
		const watcher: Watcher = { sockets: new Set(), interval, signature };
		watchers.set(workspaceId, watcher);
		return watcher;
	}

	function leave(workspaceId: string, subscriber: Subscriber): void {
		const watcher = watchers.get(workspaceId);
		if (!watcher) return;
		watcher.sockets.delete(subscriber);
		if (watcher.sockets.size === 0) {
			clearInterval(watcher.interval);
			watchers.delete(workspaceId);
		}
	}

	app.get(
		"/workspaces/:id/ws",
		{
			websocket: true,
			// A HEAD twin would reach the socket handler and crash.
			exposeHeadRoute: false,
			preHandler: workspaceUpgradeGuard(db, config, { ownerOnly: false, adminSockets }),
		},
		async (socket: WebSocket, request: FastifyRequest) => {
			// Hold incoming frames until the listeners below are attached, so a
			// browser that closes during this setup cannot be missed.
			socket.pause();

			const workspaceId = (request.params as { id: string }).id;
			const userId = request.user?.id ?? "";
			if (!userSockets.take(userId)) {
				socket.close(CloseCode.TOO_MANY_SOCKETS, "too many workspace connections");
				socket.resume();
				return;
			}

			// An administrator looking at a student's workspace is not presence: it
			// must not start the workspace or hold it up (SPEC.md §20.2).
			const present = request.workspaceRow?.owner_user_id === request.user?.id;
			if (!present) {
				adminSockets.set(workspaceId, (adminSockets.get(workspaceId) ?? 0) + 1);
			}
			// Open only for the owner, and refreshed by the browser's heartbeats.
			let presence: PresenceHold | null = null;
			const releasePresence = (): Promise<void> =>
				presence ? presence.release() : Promise.resolve();
			let released = false;
			// Every close path calls this; it gives back each slot once.
			const releaseSlots = (): void => {
				if (released) return;
				released = true;
				userSockets.release(userId);
				if (present) return;
				const left = (adminSockets.get(workspaceId) ?? 1) - 1;
				if (left > 0) adminSockets.set(workspaceId, left);
				else adminSockets.delete(workspaceId);
			};

			try {
				await setUp();
			} catch (error) {
				request.log.error({ err: error, workspaceId }, "workspace socket setup failed");
				releaseSlots();
				track(releasePresence());
				socket.close(CloseCode.SERVER_ERROR, "internal error");
				socket.resume();
			}

			// True, after giving everything back, when the browser gave up while
			// setup was waiting on the database.
			function abandoned(): boolean {
				if (socket.readyState === socket.OPEN) return false;
				track(releasePresence());
				releaseSlots();
				socket.resume();
				return true;
			}

			async function setUp(): Promise<void> {
				if (present) {
					presence = await holdPresence(db, workspaceId, request.log, {
						refreshOnTimer: false,
					});
				}
				const connectionId = presence?.connectionId;
				if (abandoned()) return;

				const workspace = await readWorkspace(workspaceId);
				if (abandoned()) return;
				const status = createStatusSender(socket);
				socket.once("close", status.stop);
				if (workspace) send(status, workspace);
				const unsubscribe = present
					? await subscribeOwner(socket, status, workspaceId)
					: (): void => {};
				if (abandoned()) {
					unsubscribe();
					return;
				}

				const subscriber: Subscriber = {
					socket,
					status,
					releasePresence,
					sessionToken: request.sessionToken,
					owner: present,
				};
				const watcher =
					watchers.get(workspaceId) ??
					startWatcher(workspaceId, workspace ? signatureOf(workspace) : "");
				watcher.sockets.add(subscriber);

				request.log.debug(
					{ workspaceId, connectionId, userId: request.user?.id },
					"workspace socket opened",
				);

				const withinBudget = messageBudget(MAX_MESSAGES_PER_SECOND);
				// Activity reported since the last database write; it is never
				// folded away by a heartbeat that came after it.
				let activityWaiting = false;

				// One database operation per socket at a time: messages that arrive
				// meanwhile become a single later update (SPEC.md §24.2).
				const report = oneAtATime(track, async () => {
					const activity = activityWaiting;
					activityWaiting = false;
					// An unhandled rejection here would end the process.
					try {
						if (socket.readyState !== socket.OPEN) return;
						// Revocation must take effect at once, so re-check the session
						// on every heartbeat (SPEC.md §5.3).
						const refusal = await refusalFor(subscriber);
						if (refusal) {
							socket.close(refusal.code, refusal.reason);
							return;
						}

						if (connectionId) await touchPresence(db, connectionId);
						// Only the owner's own key presses hold off idle stop (ADR 0032).
						if (present && activity) await recordActivity(db, workspaceId);
					} catch (error) {
						request.log.error(
							{ err: error, workspaceId },
							"workspace socket message failed",
						);
						socket.close(CloseCode.SERVER_ERROR, "internal error");
					}
				});

				function onMessage(raw: Buffer | string): void {
					if (!withinBudget()) return;
					// Malformed frames are ignored.
					const message = parseFrame(raw);
					if (!message) return;
					if (message.type === "activity") activityWaiting = true;
					report();
				}

				async function onSocketClose(): Promise<void> {
					unsubscribe();
					releaseSlots();
					leave(workspaceId, subscriber);
					request.log.debug(
						{ workspaceId, connectionId, userId: request.user?.id },
						"workspace socket closed",
					);
					await releasePresence();
				}

				socket.on("message", onMessage);
				socket.on("close", () => track(onSocketClose()));
				socket.resume();
			}
		},
	);

	// Stop polling when the server shuts down. The close frames are sent by the
	// preClose hook in server.ts, before @fastify/websocket drops the sockets.
	app.addHook("onClose", async () => {
		for (const [workspaceId, watcher] of watchers) {
			clearInterval(watcher.interval);
			watchers.delete(workspaceId);
		}
		await drain();
	});
}
