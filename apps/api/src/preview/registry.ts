import type { ApiConfig } from "@portikus/config";
import {
	type AgentCodingAgentStatus,
	AgentCodingAgentsChanged,
	type AgentListeningService,
	AgentListeningServicesChanged,
	type ListeningService,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Logger } from "@portikus/observability";
import type { Kysely } from "kysely";
import WebSocketClient, { type RawData } from "ws";
import { AgentCallError, type AgentClient, agentClientFor } from "../agent-client.js";
import { portAllowed } from "./policy.js";
import { AGENT_FRAME_RATE, ReadBudget } from "./read-budget.js";
import { revokeWorkspacePreviewSessions } from "./store.js";

/** How often the registry looks for workspaces that started or stopped. */
const POLL_INTERVAL_MS = 2000;

/** The shortest and longest wait before reconnecting to an agent. */
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

/**
 * The largest frame the control plane accepts from an agent. The agent runs
 * inside the student's container, so its output is untrusted (SPEC.md §24.1).
 */
const MAX_AGENT_FRAME_BYTES = 1024 * 1024;

/**
 * How many loopback forwards one workspace may have open at once, counting
 * both the ones a grant opened and the ones the same-origin bridge did. A
 * page inside a preview can ask the bridge for any allowed port, so without a
 * cap its JavaScript could make the agent open hundreds (SPEC.md §24.7).
 */
const MAX_FORWARDS_PER_WORKSPACE = 8;

/** How long the agent has to answer the upgrade. */
const HANDSHAKE_TIMEOUT_MS = 5000;

interface Entry {
	client: AgentClient;
	address: string;
	socket: WebSocketClient | null;
	timer: NodeJS.Timeout | null;
	attempts: number;
	services: ListeningService[];
	/**
	 * The latest agent states the workspace agent reported, by terminal. Null
	 * until its first frame arrives, so a browser is never given an empty
	 * baseline the agent did not send.
	 */
	codingAgents: AgentCodingAgentStatus[] | null;
	/** Set while a throttled coding-agents notification is waiting to go out. */
	codingAgentsTimer: NodeJS.Timeout | null;
	/**
	 * Forwards this workspace is opening right now, by port. They count
	 * towards the cap from the moment the work starts, so calls that race
	 * cannot all read the same "seven are open" and make eight more.
	 */
	opening: Map<number, Promise<void>>;
	/** True once the entry has been dropped, so a late callback does nothing. */
	closed: boolean;
	/**
	 * How fast this workspace's frames are parsed. It outlives a reconnect,
	 * so a flooding agent gains no fresh burst by dropping its socket.
	 */
	budget: ReadBudget;
}

type ListeningListener = (services: ListeningService[]) => void;
type CodingAgentsListener = () => void;

/** At most four coding-agents notifications a second per workspace (SPEC.md §24). */
const CODING_AGENTS_NOTIFY_MS = 250;

/** The frame type the workspace agent sends for agent states. */
const CODING_AGENTS_FRAME = "workspace.coding-agents.changed";

/**
 * The control plane's view of what is listening inside every running
 * workspace (BROWSER-HANDLING.md §11.1, §17). One websocket per running
 * workspace; the list is kept in memory and is the only thing the preview
 * authorization endpoint consults for reachability, so nothing a request
 * carries can name an upstream.
 */
export interface ListeningRegistry {
	/** The latest list for a workspace, already stamped and policy-marked. */
	services(workspaceId: string): ListeningService[];
	/** One service by port, or undefined when nothing is listening on it. */
	service(workspaceId: string, port: number): ListeningService | undefined;
	/**
	 * The agent address the current list came from. A preview dials only
	 * when this equals the workspace row's address, so a listener reported
	 * on one address is never reached on another (SPEC.md 24.7).
	 */
	address(workspaceId: string): string | undefined;
	/**
	 * One service by port with its protocol settled: the agent probes the
	 * port for TLS the first time a preview asks. When the agent
	 * cannot answer, the service comes back with its unprobed hint.
	 */
	serviceWithProtocol(
		workspaceId: string,
		port: number,
	): Promise<ListeningService | undefined>;
	/**
	 * The latest agent states a workspace reported, as the agent sent them:
	 * the terminal ids are not yet checked against the database. Null until
	 * the agent's first frame, and again once the workspace has dropped.
	 */
	codingAgents(workspaceId: string): AgentCodingAgentStatus[] | null;
	/**
	 * Called when one workspace's list changes, at most four times a second
	 * with the newest list ready to read, and at once when the workspace's
	 * agent connection drops (the list is then null). Returns an unsubscribe.
	 */
	subscribeCodingAgents(
		workspaceId: string,
		listener: CodingAgentsListener,
	): () => void;
	/** Called on every change for one workspace; returns an unsubscribe. */
	subscribe(workspaceId: string, listener: ListeningListener): () => void;
	/**
	 * Make sure the preview gateway can reach a port: nothing to do when it is
	 * already reachable or forwarded, otherwise ask the agent for a loopback
	 * forward. Throws the agent's error when the forward cannot be opened.
	 */
	ensureReachable(workspaceId: string, port: number): Promise<void>;
	/** Close a loopback forward this workspace no longer needs. */
	closeForward(workspaceId: string, port: number): Promise<void>;
	/**
	 * Stop what holds a port inside the workspace (SPEC.md 18.2). Throws the
	 * agent's own error, so the route can turn its code into a status.
	 */
	stopListener(workspaceId: string, port: number): Promise<void>;
	/** Start polling. Safe to call twice. */
	start(): void;
	/** Stop polling and drop every agent socket. */
	stop(): Promise<void>;
}

/** How long any probe answer stops further probes of that port. */
export const PROBE_MEMO_MS = 30_000;

export interface ProbeGuard {
	/** The agent's final answer, or null when the guess must stand. */
	probe(workspaceId: string, port: number): Promise<AgentListeningService | null>;
	/** Drop every memo of a workspace that left the registry. */
	forget(workspaceId: string): void;
	/** Drop one port's memo, for a listener the agent now reports differently. */
	forgetPort(workspaceId: string, port: number): void;
	/** How many memo entries are held; tests pin that the map is pruned. */
	memoSize(): number;
}

/**
 * Guards the agent's TLS probe. The authorize route has no rate
 * limit, so a crashed or hostile agent must cost the shared API at most one
 * call per port per memo window, and concurrent requests share one call.
 * A final answer is memoised too: an agent that re-reports the port as
 * unprobed must not force a fresh probe on every request.
 */
export function createProbeGuard(deps: {
	probe(workspaceId: string, port: number): Promise<AgentListeningService>;
	logger: Logger;
}): ProbeGuard {
	const now = (): number => Date.now();
	const inFlight = new Map<string, Promise<AgentListeningService | null>>();
	const memo = new Map<
		string,
		{ until: number; answer: AgentListeningService | null }
	>();

	function remember(key: string, answer: AgentListeningService | null): void {
		memo.set(key, { until: now() + PROBE_MEMO_MS, answer });
	}

	async function run(
		key: string,
		workspaceId: string,
		port: number,
	): Promise<AgentListeningService | null> {
		try {
			const answer = await deps.probe(workspaceId, port);
			// The agent leaves it unprobed when the socket was replaced mid-probe.
			const final = answer.protocolKnown === true ? answer : null;
			remember(key, final);
			return final;
		} catch (error) {
			remember(key, null);
			const status = error instanceof AgentCallError ? error.status : undefined;
			const fields = {
				workspaceId,
				port,
				code: error instanceof AgentCallError ? error.code : "INTERNAL",
			};
			// An agent older than the probe route answers 404; that is expected.
			if (status === 404) deps.logger.debug(fields, "protocol probe not supported");
			else deps.logger.warn(fields, "protocol probe failed");
			return null;
		}
	}

	return {
		probe(workspaceId, port) {
			const at = now();
			// Sweep expired keys so a long-running workspace cannot grow the map.
			for (const [key, held] of memo) if (held.until <= at) memo.delete(key);
			const key = `${workspaceId}:${port}`;
			const held = memo.get(key);
			if (held) return Promise.resolve(held.answer);
			const already = inFlight.get(key);
			if (already) return already;
			const work = run(key, workspaceId, port).finally(() => inFlight.delete(key));
			inFlight.set(key, work);
			return work;
		},
		forget(workspaceId) {
			const prefix = `${workspaceId}:`;
			for (const key of memo.keys()) if (key.startsWith(prefix)) memo.delete(key);
		},
		forgetPort(workspaceId, port) {
			memo.delete(`${workspaceId}:${port}`);
		},
		memoSize() {
			return memo.size;
		},
	};
}

export interface RegistryDeps {
	db: Kysely<Database>;
	config: ApiConfig;
	logger: Logger;
	/** Tests poll faster than production. */
	pollIntervalMs?: number;
}

function isCodingAgentsFrame(frame: unknown): boolean {
	return (
		typeof frame === "object" &&
		frame !== null &&
		(frame as { type?: unknown }).type === CODING_AGENTS_FRAME
	);
}

export function createListeningRegistry(deps: RegistryDeps): ListeningRegistry {
	const { db, config, logger } = deps;
	const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
	const entries = new Map<string, Entry>();
	const listeners = new Map<string, Set<ListeningListener>>();
	const codingAgentListeners = new Map<string, Set<CodingAgentsListener>>();
	let poller: NodeJS.Timeout | null = null;
	let stopped = false;
	const pending = new Set<Promise<unknown>>();
	const probeGuard = createProbeGuard({
		logger,
		probe: (workspaceId, port) => {
			const entry = entries.get(workspaceId);
			if (!entry) throw new AgentCallError("AGENT_UNAVAILABLE", "no agent connection");
			return entry.client.probeProtocol(port);
		},
	});

	function track(work: Promise<unknown>): void {
		pending.add(work);
		void work.finally(() => pending.delete(work));
	}

	/**
	 * Stamp the workspace id the agent never knows, and overwrite the
	 * reachability of any port policy refuses: "denied" is the control
	 * plane's word, never the agent's (BROWSER-HANDLING.md §11.1).
	 */
	function stamp(
		workspaceId: string,
		services: AgentListeningService[],
	): ListeningService[] {
		return services.map((service) => ({
			...service,
			workspaceId,
			previewReachability: portAllowed(config, service.port)
				? service.previewReachability
				: "denied",
		}));
	}

	function notify(workspaceId: string, services: ListeningService[]): void {
		for (const listener of listeners.get(workspaceId) ?? []) {
			try {
				listener(services);
			} catch (error) {
				logger.error({ err: error, workspaceId }, "listening listener failed");
			}
		}
	}

	function notifyCodingAgents(workspaceId: string): void {
		for (const listener of codingAgentListeners.get(workspaceId) ?? []) {
			try {
				listener();
			} catch (error) {
				logger.error({ err: error, workspaceId }, "coding agents listener failed");
			}
		}
	}

	/**
	 * Tell listeners once per fixed 250 ms window that starts at the first frame,
	 * with the newest list, so a workspace that floods frames costs one
	 * notification per window.
	 */
	function scheduleCodingAgentsNotify(workspaceId: string, entry: Entry): void {
		if (entry.codingAgentsTimer) return;
		const timer = setTimeout(() => {
			entry.codingAgentsTimer = null;
			if (entry.closed) return;
			notifyCodingAgents(workspaceId);
		}, CODING_AGENTS_NOTIFY_MS);
		timer.unref?.();
		entry.codingAgentsTimer = timer;
	}

	function onCodingAgentsFrame(
		workspaceId: string,
		entry: Entry,
		parsed: unknown,
	): void {
		const states = AgentCodingAgentsChanged.safeParse(parsed);
		if (!states.success) {
			// Field names only: the values come from the student's container.
			logger.debug(
				{
					workspaceId,
					fields: states.error.issues.map((issue) => issue.path.join(".")),
				},
				"coding agents frame rejected",
			);
			return;
		}
		// The agent resends the whole list on connect; only a change is news.
		if (JSON.stringify(states.data.terminals) === JSON.stringify(entry.codingAgents)) {
			return;
		}
		entry.codingAgents = states.data.terminals;
		scheduleCodingAgentsNotify(workspaceId, entry);
	}

	function onServicesFrame(workspaceId: string, entry: Entry, parsed: unknown): void {
		const frame = AgentListeningServicesChanged.safeParse(parsed);
		// Over-long or invalid frames are dropped and the last list kept;
		// the socket stays open so a bad agent cannot force a reconnect loop.
		if (!frame.success) return;
		forgetChangedProbes(workspaceId, entry.services, frame.data.services);
		entry.services = stamp(workspaceId, frame.data.services);
		notify(workspaceId, entry.services);
	}

	function forgetChangedProbes(
		workspaceId: string,
		current: readonly ListeningService[],
		incoming: readonly AgentListeningService[],
	): void {
		const previous = new Map(current.map((one) => [one.port, one]));
		for (const next of incoming) {
			const before = previous.get(next.port);
			// A restarted server on the same port comes back unprobed with
			// the same guessed hint, so losing "known" also clears the memo.
			const relisted = before?.protocolKnown === true && next.protocolKnown !== true;
			if (before?.protocolHint !== next.protocolHint || relisted) {
				probeGuard.forgetPort(workspaceId, next.port);
			}
		}
	}

	function onFrame(workspaceId: string, entry: Entry, raw: RawData): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString());
		} catch {
			return; // A malformed frame from the container is ignored.
		}
		if (isCodingAgentsFrame(parsed)) {
			onCodingAgentsFrame(workspaceId, entry, parsed);
			return;
		}
		onServicesFrame(workspaceId, entry, parsed);
	}

	function connect(workspaceId: string, entry: Entry): void {
		if (stopped || entry.closed) return;
		const socket = new WebSocketClient(entry.client.listeningEventsUrl(), {
			headers: { authorization: entry.client.authHeader() },
			handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
			maxPayload: MAX_AGENT_FRAME_BYTES,
		});
		entry.socket = socket;

		socket.on("open", () => {
			entry.attempts = 0;
		});

		// Frames past the read budget wait here while the socket is paused, so
		// TCP holds a flood back in the agent and none is lost. The library still
		// delivers every frame of the chunk it had already read, which can be
		// thousands of tiny ones, so a queue past the burst ends the connection
		// and the agent reconnects (SPEC.md §24.2).
		const waiting: RawData[] = [];
		let resumeTimer: NodeJS.Timeout | null = null;
		let warned = false;
		let overflowed = false;
		const drain = (): void => {
			while (waiting.length > 0) {
				if (entry.closed || entry.socket !== socket) return;
				const raw = waiting[0] as RawData;
				const wait = entry.budget.take(frameBytes(raw));
				if (wait > 0) {
					socket.pause();
					if (!warned) {
						warned = true;
						logger.warn(
							{ workspaceId },
							"agent frames over the read budget; reading paused",
						);
					}
					resumeTimer = setTimeout(() => {
						resumeTimer = null;
						drain();
					}, wait);
					resumeTimer.unref?.();
					return;
				}
				waiting.shift();
				onFrame(workspaceId, entry, raw);
			}
			socket.resume();
		};

		socket.on("message", (raw: RawData) => {
			// The rest of the chunk that overflowed still arrives after terminate.
			if (overflowed) return;
			waiting.push(raw);
			if (!resumeTimer) {
				drain();
				return;
			}
			if (waiting.length > AGENT_FRAME_RATE.burst) {
				logger.warn(
					{ workspaceId },
					"agent frames queued past the burst while paused; connection closed",
				);
				overflowed = true;
				waiting.length = 0;
				socket.terminate();
			}
		});

		socket.on("error", () => {
			// The close handler schedules the retry; an agent that is starting
			// up refuses connections, which is normal and not worth a log line.
		});

		socket.on("close", () => {
			waiting.length = 0;
			if (resumeTimer) clearTimeout(resumeTimer);
			resumeTimer = null;
			if (entry.closed || stopped) return;
			entry.socket = null;
			// A list the lost connection reported must not authorize a preview:
			// the address may be reassigned before the row catches up. The
			// reconnected agent's first list restores it (SPEC.md 24.7).
			if (entry.services.length > 0) {
				entry.services = [];
				notify(workspaceId, entry.services);
			}
			entry.attempts += 1;
			const wait = Math.min(
				RECONNECT_MIN_MS * 2 ** (entry.attempts - 1),
				RECONNECT_MAX_MS,
			);
			const timer = setTimeout(() => connect(workspaceId, entry), wait);
			timer.unref?.();
			entry.timer = timer;
		});
	}

	function drop(workspaceId: string, options: { revoke: boolean }): void {
		const entry = entries.get(workspaceId);
		if (!entry) return;
		entry.closed = true;
		if (entry.timer) clearTimeout(entry.timer);
		if (entry.codingAgentsTimer) clearTimeout(entry.codingAgentsTimer);
		// Ended at once: a socket the read budget paused cannot read the
		// agent's half of a close handshake, so close() would wait it out.
		entry.socket?.terminate();
		entries.delete(workspaceId);
		probeGuard.forget(workspaceId);
		// A stopped workspace has nothing listening, and the UI must be told.
		notify(workspaceId, []);
		notifyCodingAgents(workspaceId);
		// A preview must stop working the moment its workspace leaves running
		// (BROWSER-HANDLING.md §9.2). A shutdown is not that: the sessions
		// outlive this process.
		if (!options.revoke) return;
		track(
			revokeWorkspacePreviewSessions(db, workspaceId).catch((error) => {
				logger.error({ err: error, workspaceId }, "preview revocation failed");
			}),
		);
	}

	function newEntry(client: AgentClient, address: string): Entry {
		return {
			client,
			address,
			socket: null,
			timer: null,
			attempts: 0,
			services: [],
			codingAgents: null,
			codingAgentsTimer: null,
			opening: new Map(),
			closed: false,
			budget: new ReadBudget(),
		};
	}

	/** True while a poll is running, so two never overlap. */
	let polling = false;

	async function poll(): Promise<void> {
		// A slow poll must not be joined by the next tick: two at once would
		// each make an entry for the same workspace and orphan a socket.
		if (polling) return;
		polling = true;
		try {
			await pollOnce();
		} finally {
			polling = false;
		}
	}

	async function pollOnce(): Promise<void> {
		const rows = await db
			.selectFrom("workspaces")
			.select(["id", "state", "agent_address", "agent_token"])
			.where("state", "=", "running")
			.execute();

		const running = new Set<string>();
		for (const row of rows) {
			const client = agentClientFor(row, config.AGENT_PORT);
			if (!client) continue;
			running.add(row.id);
			const existing = entries.get(row.id);
			// A restarted workspace can come back on another address.
			if (existing && existing.address === row.agent_address) continue;
			if (existing) drop(row.id, { revoke: false });
			const entry = newEntry(client, row.agent_address ?? "");
			entries.set(row.id, entry);
			connect(row.id, entry);
		}

		for (const workspaceId of [...entries.keys()]) {
			if (!running.has(workspaceId)) drop(workspaceId, { revoke: true });
		}
	}

	return {
		services(workspaceId) {
			return entries.get(workspaceId)?.services ?? [];
		},

		service(workspaceId, port) {
			return entries.get(workspaceId)?.services.find((one) => one.port === port);
		},

		address(workspaceId) {
			return entries.get(workspaceId)?.address;
		},

		async serviceWithProtocol(workspaceId, port) {
			const entry = entries.get(workspaceId);
			const service = entry?.services.find((one) => one.port === port);
			if (!entry || !service || service.protocolKnown) return service;
			const probed = await probeGuard.probe(workspaceId, port);
			if (!probed) return service;
			// Record it now; the agent's own report follows on the events socket.
			const settled: ListeningService = {
				...service,
				protocolHint: probed.protocolHint,
				protocolKnown: true,
			};
			entry.services = entry.services.map((one) => (one.port === port ? settled : one));
			return settled;
		},

		codingAgents(workspaceId) {
			return entries.get(workspaceId)?.codingAgents ?? null;
		},

		subscribeCodingAgents(workspaceId, listener) {
			const set =
				codingAgentListeners.get(workspaceId) ?? new Set<CodingAgentsListener>();
			set.add(listener);
			codingAgentListeners.set(workspaceId, set);
			return () => {
				set.delete(listener);
				if (set.size === 0 && codingAgentListeners.get(workspaceId) === set) {
					codingAgentListeners.delete(workspaceId);
				}
			};
		},

		subscribe(workspaceId, listener) {
			const set = listeners.get(workspaceId) ?? new Set<ListeningListener>();
			set.add(listener);
			listeners.set(workspaceId, set);
			return () => {
				set.delete(listener);
				if (set.size === 0) listeners.delete(workspaceId);
			};
		},

		async ensureReachable(workspaceId, port) {
			const entry = entries.get(workspaceId);
			if (!entry) throw new Error("workspace has no agent connection");
			const service = entry.services.find((one) => one.port === port);
			if (
				service?.previewReachability === "reachable" ||
				service?.previewReachability === "forwarded"
			) {
				return;
			}
			// A forward already being opened for this port is the same work.
			const already = entry.opening.get(port);
			if (already) return already;

			const counted = new Set<number>(entry.opening.keys());
			for (const one of entry.services) {
				if (one.previewReachability === "forwarded") counted.add(one.port);
			}
			if (counted.size >= MAX_FORWARDS_PER_WORKSPACE) {
				throw new Error("this workspace has too many loopback forwards open");
			}

			const work = (async () => {
				const forward = await entry.client.openForward(port);
				// The agent's own report follows on the events socket; record the
				// forward now so a grant issued in the same second is consistent.
				entry.services = entry.services.map((one) =>
					one.port === port && forward.state === "open"
						? { ...one, previewReachability: "forwarded" }
						: one,
				);
			})();
			// Claim the slot before the first await hands control back, so a
			// racing call sees this forward as already counted.
			entry.opening.set(port, work);
			try {
				await work;
			} finally {
				// A failed forward gives its slot back.
				entry.opening.delete(port);
			}
		},

		async closeForward(workspaceId, port) {
			const entry = entries.get(workspaceId);
			if (!entry) return;
			await entry.client.closeForward(port);
		},

		async stopListener(workspaceId, port) {
			const entry = entries.get(workspaceId);
			if (!entry) {
				throw new AgentCallError(
					"AGENT_UNAVAILABLE",
					"The workspace agent could not be reached",
				);
			}
			await entry.client.stopListener(port);
		},

		start() {
			if (poller !== null || stopped) return;
			const timer = setInterval(() => {
				track(
					poll().catch((error) => {
						logger.error({ err: error }, "listening registry poll failed");
					}),
				);
			}, pollIntervalMs);
			timer.unref?.();
			poller = timer;
			track(
				poll().catch((error) => {
					logger.error({ err: error }, "listening registry poll failed");
				}),
			);
		},

		async stop() {
			stopped = true;
			if (poller) clearInterval(poller);
			poller = null;
			for (const workspaceId of [...entries.keys()]) {
				drop(workspaceId, { revoke: false });
			}
			listeners.clear();
			codingAgentListeners.clear();
			while (pending.size > 0) await Promise.allSettled([...pending]);
		},
	};
}

/** A frame's size in bytes, whichever form the socket delivered it in. */
function frameBytes(raw: RawData): number {
	if (Array.isArray(raw)) return raw.reduce((sum, part) => sum + part.byteLength, 0);
	return raw.byteLength;
}
