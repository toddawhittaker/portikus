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
 * How often open helper relays are re-checked. With the rows read uncached,
 * a relay closes within 2 seconds of its access ending (SPEC.md §24.7).
 */
const RELAY_RECHECK_MS = 1000;

/** A re-check slower than this is logged, since 2 seconds is the budget. */
const SLOW_CHECK_MS = 500;

/**
 * A re-check still unanswered after this long closes its session's relays.
 * With the tick above, the 2-second budget holds: at most one tick to start
 * the check, then this long to answer.
 */
const CHECK_DEADLINE_MS = 900;

/** Bound on remembered closed sessions, so the set cannot grow without end. */
const CLOSED_SESSIONS_MAX = 10_000;

/** Where a helper relay sends its bytes: the address Caddy would have used. */
interface RelayTarget {
	sessionId: string;
	workspaceId: string;
	port: number;
	upstream: { host: string; port: number };
}

/**
 * The loopback forwards the bridge opened, and when they close: a bridge
 * forward lives no longer than a grant's does (BROWSER-HANDLING.md §11.1), so
 * it closes when the port stops listening or the preview session ends.
 *
 * It also holds the helper relays (SPEC.md §14.4, BROWSER-HANDLING.md §10):
 * a helper's preview traffic goes through a loopback TCP relay in this
 * process, one per preview session and port, so the API can cut a helper's
 * open streams when access ends. Owners' traffic never passes through one.
 */
export interface BridgeForwards {
	/** Make a bridge port reachable, remembering it for this session. */
	ensure(workspaceId: string, sessionId: string, port: number): Promise<void>;
	/**
	 * The loopback address of this helper session's relay to a port, opened
	 * on first use. Throws for a session this process has already closed.
	 */
	relay(target: RelayTarget): Promise<string>;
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
	server: Server;
	sockets: Set<Socket>;
	/** Updated when the workspace's address changes; new connections use it. */
	upstream: { host: string; port: number };
	address: Promise<string>;
	/** Fails `address` for a caller still waiting when the relay closes. */
	abandon: () => void;
}

export function createBridgeForwards(deps: {
	registry: ListeningRegistry;
	logger: Logger;
	/** Whether a helper preview session may still reach the workspace. */
	stillAllowed: (previewSessionId: string) => Promise<boolean>;
}): BridgeForwards {
	const { registry, logger, stillAllowed } = deps;
	const tracked = new Map<string, Tracked>();
	const watchers = new Map<string, () => void>();
	const relays = new Map<string, Relay>();
	// Sessions that ended on purpose; they are never reopened. A failed
	// re-check closes relays without landing here, so a brief outage does
	// not lock a helper out until restart.
	const closedSessions = new Set<string>();
	let recheck: NodeJS.Timeout | null = null;
	// Sessions with a re-check still running; each is asked once at a time.
	const checking = new Map<string, { expired: boolean }>();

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

	/** Stop listening and destroy every connection the relay carries. */
	function closeRelay(key: string, relay: Relay): void {
		relays.delete(key);
		relay.abandon();
		relay.server.close();
		for (const socket of relay.sockets) socket.destroy();
		relay.sockets.clear();
		if (relays.size === 0 && recheck !== null) {
			clearInterval(recheck);
			recheck = null;
		}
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

	/** Pipe one client connection to the relay's upstream, both ways. */
	function carry(relay: Relay, client: Socket): void {
		const upstream = connect(relay.upstream.port, relay.upstream.host);
		for (const socket of [client, upstream]) {
			relay.sockets.add(socket);
			socket.on("error", () => undefined);
			socket.on("close", () => {
				relay.sockets.delete(socket);
				client.destroy();
				upstream.destroy();
			});
		}
		client.pipe(upstream);
		upstream.pipe(client);
	}

	/** Whether one session may still reach its workspace; a check that cannot be made says no. */
	async function sessionStillAllowed(sessionId: string): Promise<boolean> {
		const started = Date.now();
		const allowed = await stillAllowed(sessionId).catch((error) => {
			logger.warn({ err: error }, "helper relay check failed");
			return false;
		});
		const durationMs = Date.now() - started;
		if (durationMs > SLOW_CHECK_MS) {
			logger.warn({ durationMs }, "helper relay check was slow");
		}
		return allowed;
	}

	/**
	 * Re-check every session with an open relay, all at once, so a slow one
	 * delays no other. Fail closed: a session that is not allowed, or whose
	 * check has not answered by the deadline, loses its relays. A late answer
	 * is ignored, and the next tick asks again.
	 */
	function recheckRelays(): void {
		const sessions = new Set([...relays.values()].map((one) => one.sessionId));
		for (const sessionId of sessions) {
			if (checking.has(sessionId)) continue;
			const mine = { expired: false };
			checking.set(sessionId, mine);
			const release = () => {
				if (checking.get(sessionId) === mine) checking.delete(sessionId);
			};
			const deadline = setTimeout(() => {
				mine.expired = true;
				logger.warn("helper relay check did not answer in time");
				closeSessionRelays(sessionId);
				release();
			}, CHECK_DEADLINE_MS);
			deadline.unref();
			void sessionStillAllowed(sessionId)
				.then((allowed) => {
					if (!mine.expired && !allowed) closeSessionRelays(sessionId);
				})
				.finally(() => {
					clearTimeout(deadline);
					release();
				});
		}
	}

	function openRelay(key: string, target: RelayTarget): Relay {
		const server = createServer();
		server.listen(0, "127.0.0.1");
		let abandon = () => {};
		const address = new Promise<string>((resolve, reject) => {
			server.once("listening", () =>
				resolve(`127.0.0.1:${(server.address() as AddressInfo).port}`),
			);
			abandon = () => reject(new Error("the relay closed before it was listening"));
		});
		const relay: Relay = {
			sessionId: target.sessionId,
			workspaceId: target.workspaceId,
			server,
			sockets: new Set(),
			upstream: target.upstream,
			address,
			abandon,
		};
		server.on("connection", (client) => carry(relay, client));
		server.on("error", (error) => {
			logger.warn({ err: error }, "helper relay failed");
			closeRelay(key, relay);
		});
		relays.set(key, relay);
		if (recheck === null) {
			recheck = setInterval(recheckRelays, RELAY_RECHECK_MS);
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
			const relay = relays.get(key) ?? openRelay(key, target);
			relay.upstream = target.upstream;
			return relay.address;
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
		},
	};
	return bridge;
}
