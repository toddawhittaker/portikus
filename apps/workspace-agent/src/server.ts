import websocket from "@fastify/websocket";
import { SetLogLevelRequest, USAGE_CPU_LIMIT_PARAM } from "@portikus/contracts";
import {
	applyLevel,
	type Logger,
	type LogLevel,
	quietLogController,
	registerRequestLogging,
	silentLogger,
} from "@portikus/observability";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { AgentLimitsStore, agentLimitsRoute } from "./agent-limits-route.js";
import {
	AgentUsage,
	buildAgentUsageReceiver,
	startAgentUsageReceiver,
} from "./agent-usage.js";
import { agentUsageRoute } from "./agent-usage-route.js";
import { tokenAuth } from "./auth.js";
import { startUrlBroker } from "./broker.js";
import { chatRoute } from "./chat/route.js";
import { CHAT_SOCKET_DIR } from "./chat/wire.js";
import { checksRoute } from "./checks-route.js";
import { CodexLimits } from "./codex-limits.js";
import { CodingAgentBoard } from "./coding-agent-status.js";
import { type DockerRunner, dockerInventoryRoute } from "./docker-inventory.js";
import { ERROR_STATUS } from "./errors.js";
import { eventsRoute } from "./events-route.js";
import { filesRoutes } from "./files-route.js";
import { Forwards } from "./forwards.js";
import { gitRoutes } from "./git-routes.js";
import { languageServersRoute } from "./language-servers-route.js";
import {
	ListeningMonitor,
	type ListeningMonitorOptions,
	workspaceInterfaceAddress,
} from "./listening.js";
import { listeningRoutes } from "./listening-route.js";
import type { LogRing } from "./log-ring.js";
import { type PackagesRouteOptions, packagesRoutes } from "./packages-route.js";
import { PanePipes } from "./pane-pipes.js";
import { protectedTree, tmuxPidSource } from "./processes.js";
import { processesRoutes } from "./processes-route.js";
import { expectDirectoryIdentity } from "./project-dir.js";
import { projectsRoutes } from "./projects-route.js";
import { recoveryRoutes } from "./recovery-routes.js";
import { searchRoutes } from "./search-routes.js";
import { TerminalQuestions, terminalQuestionRoute } from "./terminal-questions.js";
import { TerminalRegistry } from "./terminals.js";
import { terminalsRoutes } from "./terminals-route.js";
import { hasSession, listSessions, serverPid, type TmuxServer } from "./tmux.js";
import { UsageSampler, type UsageSamplerOptions } from "./usage.js";
import { ProjectWatchers } from "./watch.js";

export interface ServerOptions {
	tokenPath: string;
	homeDir: string;
	/** The tmux socket name, `portikus` in a workspace (SPEC.md §9.7). */
	tmuxSocketName: string;
	/** The terminals unit runs tmux, so the agent never starts it. */
	tmuxExternalServer?: boolean;
	/** The process logger. Tests default to one that writes nothing. */
	logger?: Logger;
	/** The agent's own recent warnings, served at `GET /log` (ADR 0060). */
	logRing?: LogRing;
	/** Overrides the cap on concurrent event sockets. For tests. */
	maxEventSockets?: number;
	/** Overrides the project watchers, so a test can break one. For tests. */
	watchers?: ProjectWatchers;
	/** Overrides where ports are discovered and how. For tests. */
	listening?: ListeningMonitorOptions;
	/**
	 * Unix socket for `portikus-open`. Unset in tests that do not exercise
	 * the broker; production passes `/run/portikus/browser.sock`.
	 */
	brokerSocketPath?: string;
	/**
	 * Directory for the FIFOs that carry each pane's output to the clear
	 * scanner (SPEC.md §9.7). Unset in tests that do not exercise it;
	 * production passes `/run/portikus/panes`.
	 */
	panePipeDir?: string;
	/** Overrides where usage is read. For tests. */
	usage?: UsageSamplerOptions;
	/** Mount point of the recovery volume (ADR 0020). */
	recoveryRoot?: string;
	/** Overrides where the terminals unit's exit record is read. For tests. */
	terminalsExitPath?: string;
	/** Overrides where the reinstall note reads the image and dpkg. For tests. */
	packages?: Omit<PackagesRouteOptions, "homeDir">;
	/**
	 * Which agent code is running, sent on every attach so an open page can
	 * tell the agent was upgraded under it.
	 */
	build?: string;
	/** Overrides the process cap on a check, so tests do not depend on host load. */
	checkMaxProcesses?: number;
	/** Overrides the language-server process cap, so tests do not depend on host load. */
	languageServerMaxProcesses?: number;
	/** Overrides how `docker` runs for the inventory route. For tests. */
	dockerRunner?: DockerRunner;
	/**
	 * Loopback port for the coding agents' usage metrics (ADR 0057). Unset in
	 * tests that do not exercise it; production passes AGENT_USAGE_PORT.
	 */
	agentUsagePort?: number;
	/** Overrides the usage counters, so a test can feed them. For tests. */
	agentUsage?: AgentUsage;
	/** Overrides the coding-agent state board, so a test can drive it. For tests. */
	codingAgents?: CodingAgentBoard;
	/** Overrides the plan limits store, so a test can feed it. For tests. */
	agentLimits?: AgentLimitsStore;
	/** Overrides where the chat hosts listen (SPEC.md §10.8). For tests. */
	chatSocketDir?: string;
}

/** The workspace agent's HTTP and WebSocket surface (SPEC.md §9.7). */
export function buildServer(options: ServerOptions): FastifyInstance {
	// Keep the root logger: Fastify wraps it in a child, so setting a level on
	// the instance would leave this process's own debug lines silent (ADR 0012).
	const rootLogger = options.logger ?? silentLogger();
	const app = Fastify({
		// Fastify's default body limit stands for every route. The file write
		// route reads the raw stream and caps it itself (SPEC.md §11.2).
		// Cast so the instance keeps Fastify's default logger type and
		// callers can still hold it as a plain FastifyInstance.
		loggerInstance: rootLogger as FastifyBaseLogger,
		logController: quietLogController(),
	});
	// Usage is polled once a second and its body names processes, so the
	// request line stays at debug and the body is never logged (STACK.md §15).
	registerRequestLogging(app, { debugPaths: ["/health", "/usage"] });

	// The level to return to when the API clears the override (ADR 0012).
	const startLevel = rootLogger.level as LogLevel;

	const tmuxServer: TmuxServer = {
		socketName: options.tmuxSocketName,
		external: options.tmuxExternalServer ?? false,
	};
	const registry = new TerminalRegistry(options.homeDir, app.log, tmuxServer);
	const watchers = options.watchers ?? new ProjectWatchers(app.log);
	const panePipes = options.panePipeDir
		? new PanePipes({
				dir: options.panePipeDir,
				server: tmuxServer,
				onClear: (id) => registry.clearScrollback(id),
				log: app.log,
			})
		: undefined;
	if (panePipes) {
		// Terminals outlive an agent restart, and the old agent's pipes died
		// with its runtime directory (SPEC.md §9.7).
		app.addHook("onReady", async () => {
			try {
				const sessions = await listSessions(tmuxServer);
				await panePipes.adopt(sessions.map((session) => session.id));
			} catch (error) {
				app.log.warn(
					{ error: error instanceof Error ? error.message : error },
					"could not list terminals to watch for clear",
				);
			}
		});
		app.addHook("preClose", async () => {
			panePipes.stopAll();
		});
	}

	let closeBroker: () => Promise<void> = async () => {};
	if (options.brokerSocketPath) {
		const pending = startUrlBroker({
			socketPath: options.brokerSocketPath,
			homeDir: options.homeDir,
			watchers,
			log: app.log,
		});
		closeBroker = async () => {
			const handle = await pending;
			await handle.close();
		};
	}
	app.addHook("preClose", async () => {
		await closeBroker();
	});

	// Registered before @fastify/websocket's own preClose so attachments get a
	// close code before that plugin drops the sockets.
	app.addHook("preClose", async () => {
		registry.closeEverything();
	});

	// Port discovery and loopback forwards know about each other: discovery
	// reports a forwarded port as "forwarded", and a forward closes once its
	// loopback listener is gone (BROWSER-HANDLING.md §11.1).
	// The platform's own processes are protected by PID (SPEC.md §18.3).
	const procRoot = options.usage?.procRoot ?? "/proc";
	const tmuxPid = tmuxPidSource(procRoot, () => serverPid(tmuxServer));
	const protectedPids = async (fresh = false): Promise<ReadonlySet<number>> =>
		protectedTree(
			procRoot,
			options.usage?.selfPid ?? process.pid,
			await tmuxPid(fresh),
			registry.attachPids(),
		);
	const monitor = new ListeningMonitor({
		// Never reuse a cached "no tmux server" answer when protecting it (SPEC.md §18.3).
		protectedPids: () => protectedPids(true),
		...options.listening,
		logger: app.log,
		forwardedPorts: () => forwards.ports(),
	});
	const forwards = new Forwards({
		interfaceAddress:
			options.listening?.interfaceAddress === undefined
				? workspaceInterfaceAddress()
				: options.listening.interfaceAddress,
		monitor,
		logger: app.log,
	});
	monitor.subscribe(() => {
		forwards.reconcile();
	});
	monitor.start();

	const recoveryRoot = options.recoveryRoot ?? "/var/lib/portikus/recovery";
	const usage = new UsageSampler({
		homePath: options.homeDir,
		protectedPids,
		recoveryPath: recoveryRoot,
		...options.usage,
	});

	app.addHook("preClose", async () => {
		monitor.stop();
		forwards.closeEverything();
	});

	// The receiver is its own loopback server: the coding agents cannot send
	// this listener's token (ADR 0057).
	const agentUsage = options.agentUsage ?? new AgentUsage();
	const codingAgents = options.codingAgents ?? new CodingAgentBoard();
	registry.onClosed((id) => codingAgents.remove(id));
	const questions = new TerminalQuestions({
		onChange: (id, question) => codingAgents.question(id, question),
		isOpen: (id) => hasSession(id, tmuxServer),
	});
	registry.onClosed((id) => questions.remove(id));
	let agentLimits = options.agentLimits;
	if (!agentLimits) {
		const codexLimits = new CodexLimits();
		codexLimits.watch(codingAgents);
		agentLimits = new AgentLimitsStore({ codex: codexLimits.read });
	}
	const agentUsagePort = options.agentUsagePort;
	if (agentUsagePort !== undefined) {
		const receiver = buildAgentUsageReceiver(agentUsage, {
			board: codingAgents,
			limits: agentLimits,
			questions,
		});
		app.addHook("onReady", async () => {
			await startAgentUsageReceiver(receiver, agentUsagePort, app.log);
		});
		app.addHook("preClose", async () => {
			await receiver.close();
		});
	}

	// A terminal input frame is small; refuse anything far past that before it
	// is buffered (SPEC.md §9.7).
	app.register(websocket, { options: { maxPayload: 1024 * 1024 } });

	// Every route, the upgrade included, needs the token (SPEC.md §23.5). It
	// runs on request, so a caller without it never gets a body parsed.
	app.addHook("onRequest", tokenAuth(options.tokenPath));

	// A project-scoped request may name the directory it expects; every
	// project it opens is checked against it (SPEC.md §7.6). It runs just
	// before the handler, so the check reaches all the handler's work.
	app.addHook("preHandler", expectDirectoryIdentity);

	// A refused upgrade is answered over a socket Fastify does not track, so
	// close it here or shutdown waits for it forever.
	app.addHook("onResponse", async (request, reply) => {
		const upgrade = request.headers.upgrade;
		if (
			typeof upgrade === "string" &&
			upgrade.toLowerCase() === "websocket" &&
			reply.statusCode >= 400
		) {
			request.raw.socket.destroy();
		}
	});

	// Routes live in a child plugin so that @fastify/websocket has loaded and
	// wrapped the upgrade handler before they are registered.
	app.register(async (instance) => {
		instance.get("/health", async () => ({ ok: true }));

		// One sample serves the Monitor tab and the selected Running row.
		// The handler logs nothing: the body carries process names.
		instance.get("/usage", async (request) => {
			const query = request.query as Record<string, unknown>;
			const limit = Number(query[USAGE_CPU_LIMIT_PARAM]);
			return usage.read(Number.isInteger(limit) && limit > 0 ? limit : null);
		});

		// The control plane turns debug logging on and off while the agent
		// runs (ADR 0012); the level lives only in this process.
		instance.put("/log-level", async (request, reply) => {
			const parsed = SetLogLevelRequest.safeParse(request.body);
			if (!parsed.success) {
				return reply
					.code(ERROR_STATUS.BAD_REQUEST)
					.send({ error: { code: "BAD_REQUEST", message: "unknown log level" } });
			}
			// Null clears the override, so this agent goes back to the level it
			// started with, from its own environment (ADR 0012).
			applyLevel(rootLogger, startLevel, parsed.data.level);
			return reply.code(204).send();
		});

		// The ring holds only allowlisted fields (ADR 0060).
		instance.get("/log", async () => ({ lines: options.logRing?.lines() ?? [] }));

		instance.register(terminalsRoutes, {
			homeDir: options.homeDir,
			tmuxServer,
			registry,
			panePipes,
			terminalsExitPath: options.terminalsExitPath,
			build: options.build,
			chatSocketDir: options.chatSocketDir,
		});
		instance.register(terminalQuestionRoute, { questions });
		instance.register(chatRoute, {
			socketDir: options.chatSocketDir ?? CHAT_SOCKET_DIR,
			tmuxServer,
		});
		instance.register(projectsRoutes, { homeDir: options.homeDir });
		instance.register(searchRoutes, { homeDir: options.homeDir });
		instance.register(filesRoutes, { homeDir: options.homeDir });
		instance.register(gitRoutes, { homeDir: options.homeDir });
		instance.register(recoveryRoutes, { homeDir: options.homeDir, recoveryRoot });
		instance.register(checksRoute, {
			homeDir: options.homeDir,
			maxProcesses: options.checkMaxProcesses,
		});
		instance.register(packagesRoutes, {
			...options.packages,
			homeDir: options.homeDir,
		});
		instance.register(listeningRoutes, { monitor, forwards, codingAgents });
		instance.register(dockerInventoryRoute, { run: options.dockerRunner });
		instance.register(processesRoutes, {
			procRoot: options.usage?.procRoot,
			protectedPids: () => protectedPids(true),
		});
		instance.register(agentUsageRoute, { usage: agentUsage });
		instance.register(agentLimitsRoute, { limits: agentLimits });
		instance.register(eventsRoute, {
			homeDir: options.homeDir,
			maxSockets: options.maxEventSockets,
			watchers,
		});
		instance.register(languageServersRoute, {
			homeDir: options.homeDir,
			host: { maxProcesses: options.languageServerMaxProcesses },
		});
	});

	return app;
}
