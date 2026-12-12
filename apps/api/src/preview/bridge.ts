import {
	type AddressInfo,
	connect,
	createServer,
	type Server,
	type Socket,
} from "node:net";
import type { Logger } from "@portikus/observability";
import type { ListeningRegistry } from "./registry.js";

/**
 * The same-origin port bridge (BROWSER-HANDLING.md §14, pattern 2). A page in
 * a preview may call `/__portikus/ports/8000/api/users` to reach another port
 * of the SAME workspace. Caddy reserves that path, keeps the original URI in
 * `X-Forwarded-Uri` for the authorization subrequest, and strips the prefix
 * before proxying.
 */
const BRIDGE_PREFIX = "/__portikus/ports/";

/** As strict as the preview host parser: digits only, no leading zero. */
const PORT_PATTERN = /^[1-9][0-9]{0,4}$/;

export type BridgeTarget =
	/** Not a bridge request; the preview session's own port applies. */
	| { kind: "none" }
	/** The reserved prefix with something that is not a plain port after it. */
	| { kind: "invalid" }
	| { kind: "port"; port: number };

/** What port, if any, an authorization subrequest's URI asks the bridge for. */
export function parseBridgeUri(uri: unknown): BridgeTarget {
	const value = Array.isArray(uri) ? uri[0] : uri;
	if (typeof value !== "string" || value === "") return { kind: "none" };
	const path = value.split("?")[0]?.split("#")[0] ?? "";
	if (!path.startsWith(BRIDGE_PREFIX)) return { kind: "none" };

	const rest = path.slice(BRIDGE_PREFIX.length);
	// The prefix is a directory: the port is always followed by a path.
	const slash = rest.indexOf("/");
	if (slash <= 0) return { kind: "invalid" };
	const text = rest.slice(0, slash);
	if (!PORT_PATTERN.test(text)) return { kind: "invalid" };
	const port = Number(text);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return { kind: "invalid" };
	return { kind: "port", port };
}

/**
 * How often open preview relays are re-checked. With the rows read uncached,
 * a relay closes within 2 seconds of its access ending (SPEC.md §24.7).
 */
export const RELAY_RECHECK_MS = 1000;

/** A re-check slower than this is logged, since 2 seconds is the budget. */
const SLOW_CHECK_MS = 500;

/**
 * A re-check still unanswered after this long counts as one that could not
 * be made, for the sessions that fail closed. With the tick above, the
 * 2-second budget holds: at most one tick to start the check, then this
 * long to answer.
 */
export const RELAY_CHECK_DEADLINE_MS = 900;

/** Bound on remembered closed sessions, so the set cannot grow without end. */
const CLOSED_SESSIONS_MAX = 10_000;

/**
 * Relayed connections one workspace may have open at once, across every
 * port, preview session and viewer, WebSockets and event streams included
 * for as long as they stay open (SPEC.md §24.7).
 */
export const PREVIEW_CONNECTIONS_PER_WORKSPACE = 512;

/** Relayed connections the whole gateway may have open at once (SPEC.md §24.7). */
export const PREVIEW_CONNECTIONS_TOTAL = 2048;

/**
 * Relayed connections each workspace may open even when the gateway is
 * full, so a few workspaces at their own limit cannot lock every other
 * student out (SPEC.md §24.7, ADR 0088).
 */
export const PREVIEW_CONNECTIONS_FLOOR = 32;

/** Relay listeners one workspace may have, bounding file descriptors. */
export const RELAYS_PER_WORKSPACE = 64;

/** A relay with no connection and no request for this long closes. */
export const RELAY_IDLE_CLOSE_MS = 60_000;

/**
 * How long a closed relay's port stays bound, refusing every connection, so
 * no other relay can take it while Caddy may still dial it from an answer
 * given just before the close (ADR 0088).
 */
export const RELAY_PORT_HOLD_MS = 10_000;

/** A refusal is logged at most this often per workspace. */
const FULL_LOG_INTERVAL_MS = 60_000;

/** The limits above, which only tests ever change. */
export interface RelayLimits {
	connectionsPerWorkspace: number;
	connectionsTotal: number;
	connectionsFloor: number;
	relaysPerWorkspace: number;
	idleCloseMs: number;
	portHoldMs: number;
	recheckMs: number;
	checkDeadlineMs: number;
}

const DEFAULT_LIMITS: RelayLimits = {
	connectionsPerWorkspace: PREVIEW_CONNECTIONS_PER_WORKSPACE,
	connectionsTotal: PREVIEW_CONNECTIONS_TOTAL,
	connectionsFloor: PREVIEW_CONNECTIONS_FLOOR,
	relaysPerWorkspace: RELAYS_PER_WORKSPACE,
	idleCloseMs: RELAY_IDLE_CLOSE_MS,
	portHoldMs: RELAY_PORT_HOLD_MS,
	recheckMs: RELAY_RECHECK_MS,
	checkDeadlineMs: RELAY_CHECK_DEADLINE_MS,
};

/** Who a preview session lets look: the workspace's owner or a live-help helper. */
export type PreviewViewer = "owner" | "helper";

/** The workspace already has as many relay listeners as it may. */
export class RelayLimitError extends Error {
	constructor() {
		super("this workspace has too many preview relays");
		this.name = "RelayLimitError";
	}
}

/**
 * A relay that could not start listening, such as when the process is out
 * of file descriptors. The session is fine; there is just no relay now.
 */
export class RelayListenError extends Error {
	constructor() {
		super("the preview relay could not listen");
		this.name = "RelayListenError";
	}
}

/** One session the re-check asks about, as the viewer its relay was opened for. */
export interface RelayCheck {
	sessionId: string;
	viewer: PreviewViewer;
}

/** Where a preview relay sends its bytes: the workspace port being previewed. */
interface RelayTarget {
	sessionId: string;
	workspaceId: string;
	port: number;
	viewer: PreviewViewer;
	upstream: { host: string; port: number };
}

/**
 * The loopback forwards the bridge opened, and when they close: a bridge
 * forward lives no longer than a grant's does (BROWSER-HANDLING.md §11.1), so
 * it closes when the port stops listening or the preview session ends.
 *
 * It also holds the preview relays (SPEC.md §14.4, §24.7; ADR 0088): every
 * preview request, the owner's as well as a helper's, goes through a loopback
 * TCP relay in this process, one per preview session and port. The API can
 * then cut a session's open streams when its access ends, and count the
 * connections open to each workspace and in all.
 */
export interface BridgeForwards {
	/** Make a bridge port reachable, remembering it for this session. */
	ensure(workspaceId: string, sessionId: string, port: number): Promise<void>;
	/**
	 * The loopback address of this session's relay to a port, opened on first
	 * use. Throws `RelayLimitError` when the workspace has too many relays,
	 * `RelayListenError` when the relay could not listen, and another error
	 * for a session this process has already closed.
	 */
	relay(target: RelayTarget): Promise<string>;
	/**
	 * Whether the workspace, or the whole gateway, has as many relayed
	 * connections open as it may. A full answer is logged, at most once a
	 * minute per workspace.
	 */
	full(workspaceId: string): boolean;
	/** Close the forwards and relays one preview session opened. */
	closeForSession(sessionId: string): Promise<void>;
	/** Close every bridge forward and relay of one workspace. */
	closeForWorkspace(workspaceId: string): Promise<void>;
	/** Close every relay and stop the re-check, when the server stops. */
	close(): Promise<void>;
}

interface Tracked {
	workspaceId: string;
	port: number;
	sessions: Set<string>;
}

interface Relay {
	sessionId: string;
	workspaceId: string;
	viewer: PreviewViewer;
	server: Server;
	/** Every socket the relay carries, client and upstream sides alike. */
	sockets: Set<Socket>;
	/** Updated when the workspace's address changes; new connections use it. */
	upstream: { host: string; port: number };
	address: Promise<string>;
	/** Fails `address` for a caller still waiting when the relay closes. */
	abandon: (error?: Error) => void;
	/** When the relay last had a request or a connection ended, for the idle close. */
	usedAt: number;
	/** Set once the relay is closed; its listener may still be held. */
	closed: boolean;
}

export function createBridgeForwards(deps: {
	registry: ListeningRegistry;
	logger: Logger;
	/**
	 * Which of these preview sessions may still reach their workspace as the
	 * viewer named, in one query; a session left out is refused.
	 */
	stillAllowed: (checks: RelayCheck[]) => Promise<Set<string>>;
	/** Only tests pass this. */
	limits?: Partial<RelayLimits>;
}): BridgeForwards {
	const { registry, logger, stillAllowed } = deps;
	const limits: RelayLimits = { ...DEFAULT_LIMITS, ...deps.limits };
	const tracked = new Map<string, Tracked>();
	const watchers = new Map<string, () => void>();
	const relays = new Map<string, Relay>();
	// Listeners of closed relays, kept bound for the port hold.
	const held = new Set<Server>();
	// Sessions that ended on purpose; they are never reopened. A failed
	// re-check closes relays without landing here, so a brief outage does
	// not lock a viewer out until restart.
	const closedSessions = new Set<string>();
	let recheck: NodeJS.Timeout | null = null;
	// The re-check still running, if any. A new one starts only once it has
	// settled, so a stalled database never gets a pile of queries.
	let pending: { expired: boolean } | null = null;
	// Relayed connections open now, per workspace and in all.
	const openByWorkspace = new Map<string, number>();
	let openTotal = 0;
	// When each workspace's last refusal was logged.
	const fullLoggedAt = new Map<string, number>();

	const keyOf = (workspaceId: string, port: number) => `${workspaceId}|${port}`;
	const relayKeyOf = (sessionId: string, port: number) => `${sessionId}|${port}`;

	async function close(entry: Tracked): Promise<void> {
		if (!tracked.delete(keyOf(entry.workspaceId, entry.port))) return;
		const stillWatched = [...tracked.values()].some(
			(one) => one.workspaceId === entry.workspaceId,
		);
		if (!stillWatched) {
			watchers.get(entry.workspaceId)?.();
			watchers.delete(entry.workspaceId);
		}
		await registry.closeForward(entry.workspaceId, entry.port).catch((error) => {
			logger.warn(
				{ err: error, workspaceId: entry.workspaceId, port: entry.port },
				"bridge forward could not be closed",
			);
		});
	}

	/** Watch a workspace so a port that stops listening loses its forward. */
	function watch(workspaceId: string): void {
		if (watchers.has(workspaceId)) return;
		const off = registry.subscribe(workspaceId, (services) => {
			for (const entry of [...tracked.values()]) {
				if (entry.workspaceId !== workspaceId) continue;
				const live = services.some(
					(one) => one.port === entry.port && one.previewReachability !== "denied",
				);
				if (!live) void close(entry);
			}
		});
		watchers.set(workspaceId, off);
	}

	/**
	 * Which limit, if any, the workspace or the gateway has reached. Below
	 * its floor a workspace is never held to the gateway's limit, so the
	 * gateway's count may pass its limit by at most the floor per workspace.
	 */
	function limitReached(workspaceId: string): "workspace" | "gateway" | null {
		const open = openByWorkspace.get(workspaceId) ?? 0;
		if (open >= limits.connectionsPerWorkspace) return "workspace";
		if (open < limits.connectionsFloor) return null;
		if (openTotal >= limits.connectionsTotal) return "gateway";
		return null;
	}

	/** Log a refusal at most once a minute per workspace; ids and the limit only. */
	function reportFull(workspaceId: string, limit: "workspace" | "gateway"): void {
		const now = Date.now();
		const last = fullLoggedAt.get(workspaceId);
		if (last !== undefined && now - last < FULL_LOG_INTERVAL_MS) return;
		for (const [id, at] of fullLoggedAt) {
			if (now - at >= FULL_LOG_INTERVAL_MS) fullLoggedAt.delete(id);
		}
		fullLoggedAt.set(workspaceId, now);
		logger.warn({ workspaceId, limit }, "preview connection limit reached");
	}

	function stopTickWhenIdle(): void {
		if (relays.size === 0 && recheck !== null) {
			clearInterval(recheck);
			recheck = null;
		}
	}

	/**
	 * Destroy every connection the relay carries at once, and keep its port
	 * bound for the hold, refusing every new connection, before letting it go.
	 */
	function closeRelay(key: string, relay: Relay): void {
		if (relays.get(key) === relay) relays.delete(key);
		if (relay.closed) return;
		relay.closed = true;
		relay.abandon();
		for (const socket of relay.sockets) socket.destroy();
		relay.sockets.clear();
		const { server } = relay;
		held.add(server);
		const release = setTimeout(() => {
			held.delete(server);
			server.close();
		}, limits.portHoldMs);
		release.unref();
		stopTickWhenIdle();
	}

	function closeSessionRelays(sessionId: string): void {
		for (const [key, relay] of [...relays]) {
			if (relay.sessionId === sessionId) closeRelay(key, relay);
		}
	}

	function endSession(sessionId: string): void {
		closedSessions.delete(sessionId);
		closedSessions.add(sessionId);
		for (const old of closedSessions) {
			if (closedSessions.size <= CLOSED_SESSIONS_MAX) break;
			closedSessions.delete(old);
		}
		closeSessionRelays(sessionId);
	}

	/**
	 * Pipe one client connection to the relay's upstream, both ways, counting
	 * the pair as one open connection until either side ends.
	 */
	function carry(relay: Relay, client: Socket): void {
		const { workspaceId } = relay;
		openByWorkspace.set(workspaceId, (openByWorkspace.get(workspaceId) ?? 0) + 1);
		openTotal += 1;
		let released = false;
		const releaseCount = () => {
			if (released) return;
			released = true;
			const left = (openByWorkspace.get(workspaceId) ?? 1) - 1;
			if (left > 0) openByWorkspace.set(workspaceId, left);
			else openByWorkspace.delete(workspaceId);
			openTotal -= 1;
			relay.usedAt = Date.now();
		};

		const upstream = connect(relay.upstream.port, relay.upstream.host);
		for (const socket of [client, upstream]) {
			relay.sockets.add(socket);
			socket.on("error", () => undefined);
			socket.on("close", () => {
				relay.sockets.delete(socket);
				releaseCount();
				client.destroy();
				upstream.destroy();
			});
		}
		client.pipe(upstream);
		upstream.pipe(client);
	}

	/** Accept a connection into the relay, or refuse it past a limit. */
	function accept(relay: Relay, client: Socket): void {
		if (relay.closed) {
			client.destroy();
			return;
		}
		const limit = limitReached(relay.workspaceId);
		if (limit !== null) {
			reportFull(relay.workspaceId, limit);
			client.destroy();
			return;
		}
		carry(relay, client);
	}

	/**
	 * Which sessions may still reach their workspace as their viewer, or
	 * "unknown" when the check could not be made.
	 */
	async function sessionsStillAllowed(
		checks: RelayCheck[],
	): Promise<Set<string> | "unknown"> {
		const started = Date.now();
		const allowed = await stillAllowed(checks).catch((error) => {
			logger.warn({ err: error }, "preview relay check failed");
			return "unknown" as const;
		});
		const durationMs = Date.now() - started;
		if (durationMs > SLOW_CHECK_MS) {
			logger.warn({ durationMs }, "preview relay check was slow");
		}
		return allowed;
	}

	/** The sessions with an open relayed connection, and the viewer of each. */
	function sessionsWithConnections(): Map<string, PreviewViewer> {
		const sessions = new Map<string, PreviewViewer>();
		for (const relay of relays.values()) {
			if (relay.sockets.size > 0) sessions.set(relay.sessionId, relay.viewer);
		}
		return sessions;
	}

	/** Close the relays of every helper session with an open connection. */
	function closeHelpers(): void {
		for (const [sessionId, viewer] of sessionsWithConnections()) {
			if (viewer === "helper") closeSessionRelays(sessionId);
		}
	}

	/**
	 * Re-check every session with an open relayed connection in one query.
	 * A session refused loses its relays, whenever the answer arrives. A
	 * check that fails, or is still unanswered at the deadline, closes
	 * helpers' relays and leaves owners' open, as a terminal's re-check does
	 * (SPEC.md §24.7, ADR 0088). No new check starts while one is pending;
	 * until it settles, each tick past the deadline closes any helper's
	 * relays, since no check can be made for them either.
	 */
	function recheckRelays(): void {
		if (pending !== null) {
			if (pending.expired) closeHelpers();
			return;
		}
		const sessions = sessionsWithConnections();
		if (sessions.size === 0) return;
		const mine = { expired: false };
		pending = mine;
		const deadline = setTimeout(() => {
			mine.expired = true;
			logger.warn(
				{ sessions: sessions.size },
				"preview relay check did not answer in time",
			);
			closeHelpers();
		}, limits.checkDeadlineMs);
		deadline.unref();
		const checks = [...sessions].map(([sessionId, viewer]) => ({ sessionId, viewer }));
		void sessionsStillAllowed(checks)
			.then((allowed) => {
				for (const { sessionId, viewer } of checks) {
					const refused =
						allowed === "unknown" ? viewer === "helper" : !allowed.has(sessionId);
					if (refused) closeSessionRelays(sessionId);
				}
			})
			.finally(() => {
				clearTimeout(deadline);
				if (pending === mine) pending = null;
			});
	}

	/** Close relays with no connection and no request for the idle time. */
	function closeIdleRelays(): void {
		const now = Date.now();
		for (const [key, relay] of [...relays]) {
			if (relay.sockets.size === 0 && now - relay.usedAt >= limits.idleCloseMs) {
				closeRelay(key, relay);
			}
		}
	}

	function openRelay(key: string, target: RelayTarget): Relay {
		const listeners = [...relays.values()].filter(
			(one) => one.workspaceId === target.workspaceId,
		).length;
		if (listeners >= limits.relaysPerWorkspace) {
			reportFull(target.workspaceId, "workspace");
			throw new RelayLimitError();
		}
		const server = createServer();
		server.listen(0, "127.0.0.1");
		let abandon: (error?: Error) => void = () => {};
		const address = new Promise<string>((resolve, reject) => {
			server.once("listening", () =>
				resolve(`127.0.0.1:${(server.address() as AddressInfo).port}`),
			);
			abandon = (error) =>
				reject(error ?? new Error("the relay closed before it was listening"));
		});
		// A caller that has gone is not left with an unhandled rejection.
		address.catch(() => undefined);
		const relay: Relay = {
			sessionId: target.sessionId,
			workspaceId: target.workspaceId,
			viewer: target.viewer,
			server,
			sockets: new Set(),
			upstream: target.upstream,
			address,
			abandon,
			usedAt: Date.now(),
			closed: false,
		};
		server.on("connection", (client) => accept(relay, client));
		server.on("error", (error) => {
			logger.warn({ err: error }, "preview relay failed");
			// Before it listens, the caller learns the relay could not start.
			relay.abandon(new RelayListenError());
			closeRelay(key, relay);
		});
		relays.set(key, relay);
		if (recheck === null) {
			recheck = setInterval(() => {
				recheckRelays();
				closeIdleRelays();
			}, limits.recheckMs);
			recheck.unref();
		}
		return relay;
	}

	const bridge: BridgeForwards = {
		async ensure(workspaceId, sessionId, port) {
			const before = registry.service(workspaceId, port);
			await registry.ensureReachable(workspaceId, port);
			const key = keyOf(workspaceId, port);
			const entry = tracked.get(key);
			if (entry) {
				// A forward the bridge already opened: this session is using it
				// too, so it must outlive whichever session ends first.
				entry.sessions.add(sessionId);
				return;
			}
			// A service already reachable needed no forward, so the bridge owns
			// nothing to close for it.
			if (before?.previewReachability !== "unknown") return;
			tracked.set(key, { workspaceId, port, sessions: new Set([sessionId]) });
			watch(workspaceId);
		},

		async relay(target) {
			if (closedSessions.has(target.sessionId)) {
				throw new Error("this preview session's relays were closed");
			}
			const key = relayKeyOf(target.sessionId, target.port);
			let relay = relays.get(key);
			// A session never changes viewer; if one ever did, its relay must
			// be re-checked as the new one.
			if (relay && relay.viewer !== target.viewer) {
				closeRelay(key, relay);
				relay = undefined;
			}
			relay ??= openRelay(key, target);
			relay.upstream = target.upstream;
			relay.usedAt = Date.now();
			return relay.address;
		},

		full(workspaceId) {
			const limit = limitReached(workspaceId);
			if (limit === null) return false;
			reportFull(workspaceId, limit);
			return true;
		},

		async closeForSession(sessionId) {
			endSession(sessionId);
			for (const entry of [...tracked.values()]) {
				if (!entry.sessions.delete(sessionId)) continue;
				// Another live preview session may still be using this port.
				if (entry.sessions.size === 0) await close(entry);
			}
		},

		async closeForWorkspace(workspaceId) {
			for (const [key, relay] of [...relays]) {
				if (relay.workspaceId === workspaceId) closeRelay(key, relay);
			}
			for (const entry of [...tracked.values()]) {
				if (entry.workspaceId === workspaceId) await close(entry);
			}
		},

		async close() {
			for (const [key, relay] of [...relays]) closeRelay(key, relay);
			for (const server of held) server.close();
			held.clear();
		},
	};
	return bridge;
}
