import {
	CONTROLLER_BUDGET_HEADER,
	CONTROLLER_SHORT_BUDGET_MS,
	type ControllerErrorCode,
	CreateInstanceRequest,
	GROW_BUDGET_MS,
	GrowVolumesRequest,
	INSTANCE_CREATE_BUDGET_MS,
	InstanceName,
	InstanceSignalRequest,
	KeptHomeVolumeName,
	MAINTENANCE_BUDGET_MS,
	PROCESS_SIGNAL_BUDGET_MS,
	PreChangeSnapshotName,
	RebuildInstanceRequest,
	ResetDockerRequest,
	SeedBuildRequest,
	SetCpuAllowanceRequest,
	SetInstanceLimitsRequest,
	SetLogLevelRequest,
	StartInstanceRequest,
	StopInstanceRequest,
	startBudgetMs,
	stopBudgetMs,
	WorkspaceInstanceName,
	WorkspaceVolumeName,
} from "@portikus/contracts";
import {
	applyLevel,
	type Logger,
	type LogLevel,
	quietLogController,
	registerRequestLogging,
	silentLogger,
} from "@portikus/observability";
import Fastify, {
	type FastifyBaseLogger,
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import { tokenAuth } from "./auth.js";
import { SeedBuildBusyError, type SeedBuildHost, SeedBuilds } from "./docker-seed.js";
import { type EgressRouteOptions, registerEgressRoutes } from "./egress/routes.js";
import { VolumeInUseError } from "./host.js";
import { IncusError } from "./incus.js";
import type { WorkspaceProvider } from "./provider.js";
import { InstanceNotStoppedError } from "./provider-host.js";

const ERROR_STATUS: Record<ControllerErrorCode, number> = {
	BAD_REQUEST: 400,
	INVALID_NAME: 400,
	UNAUTHORIZED: 401,
	NOT_FOUND: 404,
	ALREADY_EXISTS: 409,
	INCUS_UNAVAILABLE: 503,
	TIMEOUT: 504,
	OPERATION_FAILED: 500,
	IMAGE_NOT_FOUND: 404,
	STORAGE_FULL: 507,
	POOL_FULL: 507,
};

interface Schema<T> {
	safeParse(
		value: unknown,
	):
		| { success: true; data: T }
		| { success: false; error: { issues: Array<{ message: string }> } };
}

/** Parse a request value, or answer 400 BAD_REQUEST and return null. */
function parseOr400<T>(
	schema: Schema<T>,
	value: unknown,
	reply: FastifyReply,
	message?: string,
): T | null {
	const parsed = schema.safeParse(value);
	if (parsed.success) return parsed.data;
	reply.code(400).send({
		code: "BAD_REQUEST",
		message: message ?? parsed.error.issues.map((i) => i.message).join("; "),
	});
	return null;
}

/** Check an instance name from the path, or answer 400 INVALID_NAME. */
function validName(name: string, reply: FastifyReply): boolean {
	if (InstanceName.safeParse(name).success) return true;
	reply.code(400).send({ code: "INVALID_NAME", message: "invalid instance name" });
	return false;
}

/**
 * One signal for a request: aborted when the caller's budget header runs out
 * (or `fallbackMs` without one; a larger header is clamped to it, since a
 * timer past 2^31-1 ms fires at once), or when the caller hangs up before the reply
 * is sent (ADR 0034). Incus requests keep their own default timeout too.
 */
export function callerSignal(
	request: FastifyRequest,
	reply: FastifyReply,
	fallbackMs: number,
): AbortSignal {
	const header = Number(request.headers[CONTROLLER_BUDGET_HEADER]);
	const budgetMs =
		Number.isSafeInteger(header) && header > 0
			? Math.min(header, fallbackMs)
			: fallbackMs;
	const controller = new AbortController();
	// Fastify logs only on reply, so an operator would otherwise not see why work stopped.
	const abort = (why: string) => {
		if (controller.signal.aborted) return;
		const instance = (request.params as { name?: string } | undefined)?.name;
		request.log.info({ route: request.routeOptions?.url, instance }, why);
		controller.abort(new IncusError("TIMEOUT", why));
	};
	const timer = setTimeout(() => abort("caller budget ran out"), budgetMs);
	timer.unref();
	reply.raw.once("close", () => {
		clearTimeout(timer);
		if (!reply.raw.writableEnded) abort("caller hung up");
	});
	return controller.signal;
}

interface Flight {
	controller: AbortController;
	promise: Promise<unknown>;
	/** Callers still waiting; the work is aborted when this falls to zero. */
	waiters: number;
	/** Settles, never rejects, once the work has finished and the entry is gone. */
	settled: Promise<void>;
}

/** What a per-instance route knows once its operation has finished. */
interface RouteDone<B> {
	name: string;
	body: B;
	log: FastifyBaseLogger;
	durationMs: number;
}

interface ServerOptions {
	provider: WorkspaceProvider;
	token: string;
	/** The process logger. Tests default to one that writes nothing. */
	logger?: Logger;
	/** Where the egress routes meet the root helper; tests point it elsewhere. */
	egress?: EgressRouteOptions;
	/** Where a Docker seed is built. */
	seedHost: SeedBuildHost;
}

export function buildServer(opts: ServerOptions): FastifyInstance {
	const { provider, token } = opts;
	// Keep the root logger: Fastify wraps it in a child, so setting a level on
	// the instance would leave this process's own debug lines silent (ADR 0012).
	const rootLogger = opts.logger ?? silentLogger();
	const app = Fastify({
		// Cast so the instance keeps Fastify's default logger type and
		// callers can still hold it as a plain FastifyInstance.
		loggerInstance: rootLogger as FastifyBaseLogger,
		logController: quietLogController(),
	});
	// The worker polls /docker-seed every minute; "no seed yet" is a normal 404.
	registerRequestLogging(app, { debugPaths: ["/health", "/docker-seed"] });

	// The level to return to when the worker clears the override (ADR 0012).
	const startLevel = rootLogger.level as LogLevel;

	app.addHook("preHandler", tokenAuth(token));

	const inflight = new Map<string, Flight>();

	/**
	 * Run `fn` once per key; callers that arrive meanwhile share its result.
	 * The shared work gets its own signal, aborted only when every caller
	 * with a signal has left and none without one waits (ADR 0034). A caller
	 * whose signal aborts is rejected at once. A caller that arrives while an
	 * aborted run winds down waits for it, then starts a fresh run.
	 */
	function singleFlight<T>(
		key: string,
		caller: AbortSignal | undefined,
		fn: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		if (caller?.aborted) return Promise.reject(caller.reason);
		const existing = inflight.get(key);
		if (existing?.controller.signal.aborted) {
			if (!caller) return existing.settled.then(() => singleFlight(key, caller, fn));
			// A caller that gives up during the wait is answered now and starts nothing.
			return new Promise<T>((resolve, reject) => {
				const onAbort = (): void => reject(caller.reason);
				caller.addEventListener("abort", onAbort, { once: true });
				void existing.settled.then(() => {
					caller.removeEventListener("abort", onAbort);
					singleFlight(key, caller, fn).then(resolve, reject);
				});
			});
		}
		let flight = existing;
		if (!flight) {
			const controller = new AbortController();
			const promise = fn(controller.signal);
			const created: Flight = {
				controller,
				promise,
				waiters: 0,
				// Drop the entry as the work settles, so a request arriving in the
				// settlement window performs the operation instead of joining an
				// already-finished one.
				settled: promise.then(
					() => forget(key, created),
					() => forget(key, created),
				),
			};
			inflight.set(key, created);
			flight = created;
		}
		return join(flight, caller) as Promise<T>;
	}

	function forget(key: string, flight: Flight): void {
		if (inflight.get(key) === flight) inflight.delete(key);
	}

	function join(flight: Flight, caller: AbortSignal | undefined): Promise<unknown> {
		flight.waiters++;
		if (!caller) return flight.promise;
		const leave = (): void => {
			flight.waiters--;
			if (flight.waiters === 0) flight.controller.abort(caller.reason);
		};
		if (caller.aborted) {
			leave();
			return Promise.reject(caller.reason);
		}
		return new Promise((resolve, reject) => {
			const onAbort = (): void => {
				leave();
				reject(caller.reason);
			};
			caller.addEventListener("abort", onAbort, { once: true });
			flight.promise.then(
				(value) => {
					caller.removeEventListener("abort", onAbort);
					resolve(value);
				},
				(err) => {
					caller.removeEventListener("abort", onAbort);
					reject(err);
				},
			);
		});
	}

	/**
	 * The shape every per-instance route shares: check the name, then the body,
	 * run under the caller's budget (ADR 0034), and answer any error. With a
	 * `flight` key, concurrent callers for one instance share a single run.
	 */
	function instanceRoute<B, R>(spec: {
		body?: Schema<B>;
		budgetMs: number | ((body: B) => number);
		flight?: string;
		run: (name: string, body: B, signal: AbortSignal) => Promise<R>;
		send: (reply: FastifyReply, result: R, done: RouteDone<B>) => FastifyReply;
	}) {
		return async (request: FastifyRequest, reply: FastifyReply) => {
			const { name } = request.params as { name: string };
			if (!validName(name, reply)) return reply;
			const body = spec.body
				? parseOr400(spec.body, request.body ?? {}, reply)
				: (undefined as B);
			if (body === null) return reply;
			const started = Date.now();
			const budgetMs =
				typeof spec.budgetMs === "number" ? spec.budgetMs : spec.budgetMs(body);
			const signal = callerSignal(request, reply, budgetMs);
			try {
				const result = spec.flight
					? await singleFlight(`${spec.flight}:${name}`, signal, (shared) =>
							spec.run(name, body, shared),
						)
					: await spec.run(name, body, signal);
				return spec.send(reply, result, {
					name,
					body,
					log: request.log,
					durationMs: Date.now() - started,
				});
			} catch (err) {
				return sendError(reply, err, signal);
			}
		};
	}

	app.get("/health", async () => {
		const incusOk = await provider.healthy();
		return {
			status: "ok",
			service: "workspace-controller",
			uptimeSeconds: process.uptime(),
			incus: incusOk ? "reachable" : "unreachable",
		};
	});

	// The worker turns debug logging on and off while the controller runs
	// (ADR 0012); the level lives only in this process.
	app.put("/log-level", async (request, reply) => {
		const body = parseOr400(
			SetLogLevelRequest,
			request.body,
			reply,
			"unknown log level",
		);
		if (body === null) return reply;
		// Null clears the override, so the controller goes back to the level it
		// started with, from its own environment (ADR 0012).
		applyLevel(rootLogger, startLevel, body.level);
		return reply.code(204).send();
	});

	app.post("/instances", async (request, reply) => {
		const body = parseOr400(CreateInstanceRequest, request.body, reply);
		if (body === null) return reply;
		const started = Date.now();
		const signal = callerSignal(request, reply, INSTANCE_CREATE_BUDGET_MS);
		try {
			const result = await singleFlight(`create:${body.name}`, signal, (shared) =>
				provider.create(
					body.name,
					{
						homeGiB: body.homeGiB,
						dockerGiB: body.dockerGiB,
						recoveryGiB: body.recoveryGiB,
					},
					shared,
				),
			);
			request.log.info(
				{
					instance: body.name,
					created: result.created,
					durationMs: Date.now() - started,
				},
				"instance created",
			);
			const status = result.created ? 201 : 200;
			return reply.code(status).send(result);
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	app.post(
		"/instances/:name/start",
		instanceRoute({
			body: StartInstanceRequest,
			budgetMs: (body) => startBudgetMs(body.timeoutSeconds),
			flight: "start",
			run: (name, body, signal) => provider.start(name, body, signal),
			send: (reply, result, { name, log, durationMs }) => {
				log.info({ instance: name, durationMs }, "instance started");
				return reply.code(200).send(result);
			},
		}),
	);

	app.post(
		"/instances/:name/stop",
		instanceRoute({
			body: StopInstanceRequest,
			budgetMs: (body) => stopBudgetMs(body.timeoutSeconds),
			flight: "stop",
			run: (name, body, signal) =>
				provider.stop(name, { timeoutSeconds: body.timeoutSeconds }, signal),
			send: (reply, result, { name, log, durationMs }) => {
				log.info(
					{ instance: name, forced: result.forced, durationMs },
					"instance stopped",
				);
				return reply.code(200).send(result);
			},
		}),
	);

	// Maintenance operations (ADR 0021). The worker stops the instance first;
	// the provider refuses a running one and this answers 409.
	app.post(
		"/instances/:name/reset-docker",
		instanceRoute({
			body: ResetDockerRequest,
			budgetMs: MAINTENANCE_BUDGET_MS,
			flight: "reset-docker",
			run: (name, body, signal) =>
				provider.resetDocker(name, { dockerGiB: body.dockerGiB }, signal),
			send: (reply, _result, { name, log, durationMs }) => {
				log.info({ instance: name, durationMs }, "docker reset");
				return reply.code(204).send();
			},
		}),
	);

	app.post(
		"/instances/:name/rebuild",
		instanceRoute({
			body: RebuildInstanceRequest,
			budgetMs: MAINTENANCE_BUDGET_MS,
			flight: "rebuild",
			run: (name, body, signal) => provider.rebuild(name, body, signal),
			send: (reply, result, { name, body, log, durationMs }) => {
				log.info(
					{ instance: name, resetDocker: body.resetDocker, durationMs },
					"instance rebuilt",
				);
				return reply.code(200).send(result);
			},
		}),
	);

	app.get("/instances", async (request, reply) => {
		const signal = callerSignal(request, reply, CONTROLLER_SHORT_BUDGET_MS);
		try {
			const result = await provider.list(signal);
			return reply.code(200).send(result);
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	// The worker samples this once a minute for the admin Health tab (SPEC.md §25.6).
	app.get("/host", async (request, reply) => {
		const signal = callerSignal(request, reply, CONTROLLER_SHORT_BUDGET_MS);
		try {
			return reply.code(200).send(await provider.hostSnapshot(signal));
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	// The worker samples this once a minute for the resource guard (ADR 0032).
	app.get("/instances/usage", async (request, reply) => {
		const signal = callerSignal(request, reply, CONTROLLER_SHORT_BUDGET_MS);
		try {
			return reply.code(200).send({ instances: await provider.usage(signal) });
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	// The worker asks for this when an administrator presses Refresh (ADR 0037).
	app.get(
		"/instances/:name/processes",
		instanceRoute({
			budgetMs: CONTROLLER_SHORT_BUDGET_MS,
			flight: "processes",
			run: (name, _body, signal) => provider.processes(name, signal),
			send: (reply, processes) => reply.code(200).send({ processes }),
		}),
	);

	// The worker asks for this when an administrator stops one process
	// (ADR 0087). The answer comes from the host's /proc, never the workspace.
	app.post("/instances/:name/processes/:pid/signal", async (request, reply) => {
		const raw = (request.params as { pid: string }).pid;
		const pid = /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : 0;
		if (!(pid > 0 && pid <= 2 ** 31 - 1)) {
			return reply.code(400).send({ code: "BAD_REQUEST", message: "invalid pid" });
		}
		return instanceRoute({
			body: InstanceSignalRequest,
			budgetMs: PROCESS_SIGNAL_BUDGET_MS,
			run: (name, body, signal) => provider.signalProcess(name, pid, body, signal),
			send: (reply, result, { name, body, log, durationMs }) => {
				log.info(
					{ instance: name, signal: body.signal, outcome: result.outcome, durationMs },
					"process signalled",
				);
				return reply.code(200).send(result);
			},
		})(request, reply);
	});

	app.put(
		"/instances/:name/cpu-allowance",
		instanceRoute({
			body: SetCpuAllowanceRequest,
			budgetMs: CONTROLLER_SHORT_BUDGET_MS,
			run: (name, body, signal) =>
				provider.setCpuAllowance(name, body.allowance, signal),
			send: (reply) => reply.code(204).send(),
		}),
	);

	// Per-workspace limits on the instance, never the profile (SPEC.md §19.3).
	app.put(
		"/instances/:name/limits",
		instanceRoute({
			body: SetInstanceLimitsRequest,
			budgetMs: CONTROLLER_SHORT_BUDGET_MS,
			run: (name, body, signal) => provider.setLimits(name, body, signal),
			send: (reply) => reply.code(204).send(),
		}),
	);

	// The worker's daily package survey reads the apt hook's list (SPEC.md §20.1).
	app.get(
		"/instances/:name/added-packages",
		instanceRoute({
			budgetMs: CONTROLLER_SHORT_BUDGET_MS,
			run: (name, _body, signal) => provider.addedPackages(name, signal),
			send: (reply, result) => reply.code(200).send(result),
		}),
	);

	// Swap an imported home in, keeping the old one (ADR 0021's pattern).
	app.post(
		"/instances/:name/replace-home",
		instanceRoute({
			budgetMs: MAINTENANCE_BUDGET_MS,
			flight: "replace-home",
			run: (name, _body, signal) => provider.replaceHome(name, signal),
			send: (reply, result, { name, log, durationMs }) => {
				log.info({ instance: name, kept: result.kept, durationMs }, "home replaced");
				return reply.code(200).send(result);
			},
		}),
	);

	app.get("/volumes/kept", async (request, reply) => {
		const signal = callerSignal(request, reply, CONTROLLER_SHORT_BUDGET_MS);
		try {
			return reply.code(200).send(await provider.keptVolumes(signal));
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	// Only pre-change snapshots of a workspace's own volumes can be deleted.
	app.delete("/volumes/:volume/snapshots/:snapshot", async (request, reply) => {
		const params = request.params as { volume: string; snapshot: string };
		if (
			!WorkspaceVolumeName.safeParse(params.volume).success ||
			!PreChangeSnapshotName.safeParse(params.snapshot).success
		) {
			return reply.code(400).send({
				code: "BAD_REQUEST",
				message: "only pre-change snapshots can be deleted",
			});
		}
		const signal = callerSignal(request, reply, MAINTENANCE_BUDGET_MS);
		try {
			await provider.deleteSnapshot(params.volume, params.snapshot, signal);
			return reply.code(204).send();
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	// Only a home kept by Replace home can be deleted by name.
	app.delete("/volumes/:volume", async (request, reply) => {
		const params = request.params as { volume: string };
		if (!KeptHomeVolumeName.safeParse(params.volume).success) {
			return reply
				.code(400)
				.send({ code: "BAD_REQUEST", message: "only kept homes can be deleted" });
		}
		const signal = callerSignal(request, reply, MAINTENANCE_BUDGET_MS);
		try {
			await provider.deleteKeptHome(params.volume, signal);
			return reply.code(204).send();
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	// Retention deletes a student's whole workspace (SPEC.md 24.9, 25.10).
	app.delete("/instances/:name", async (request, reply) => {
		const { name } = request.params as { name: string };
		if (!WorkspaceInstanceName.safeParse(name).success) {
			return reply
				.code(400)
				.send({ code: "INVALID_NAME", message: "not a workspace instance" });
		}
		const signal = callerSignal(request, reply, MAINTENANCE_BUDGET_MS);
		try {
			await singleFlight(`delete:${name}`, signal, (shared) =>
				provider.deleteWorkspace(name, shared),
			);
			return reply.code(204).send();
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	app.post(
		"/instances/:name/volumes",
		instanceRoute({
			body: GrowVolumesRequest,
			budgetMs: GROW_BUDGET_MS,
			run: (name, body, signal) => provider.growVolumes(name, body, signal),
			send: (reply, result, { name, log }) => {
				log.info({ instance: name, ...result }, "volumes grown");
				return reply.code(200).send(result);
			},
		}),
	);

	// The Docker seed: one build at a time, polled by the worker.
	const seedBuilds = new SeedBuilds(opts.seedHost, rootLogger);

	app.post("/docker-seed/builds", async (request, reply) => {
		const body = parseOr400(SeedBuildRequest, request.body, reply);
		if (body === null) return reply;
		try {
			return reply.code(202).send(seedBuilds.start(body));
		} catch (err) {
			return sendError(reply, err);
		}
	});

	app.get("/docker-seed/builds/:id", async (request, reply) => {
		const { id } = request.params as { id: string };
		const status = seedBuilds.get(id);
		if (!status) {
			return reply.code(404).send({ code: "NOT_FOUND", message: "no such seed build" });
		}
		return reply.code(200).send(status);
	});

	app.get("/docker-seed", async (request, reply) => {
		const signal = callerSignal(request, reply, CONTROLLER_SHORT_BUDGET_MS);
		try {
			const seed = await provider.seedInfo(signal);
			if (!seed) {
				return reply.code(404).send({ code: "NOT_FOUND", message: "no Docker seed" });
			}
			return reply.code(200).send(seed);
		} catch (err) {
			return sendError(reply, err, signal);
		}
	});

	registerEgressRoutes(app, opts.egress);

	return app;
}

function sendError(
	reply: { code: (n: number) => { send: (b: unknown) => unknown } },
	err: unknown,
	signal?: AbortSignal,
): unknown {
	// Once the caller's deadline has passed, its reason (a TIMEOUT) is the answer, not the side effect.
	if (signal?.aborted) err = signal.reason;
	if (
		err instanceof InstanceNotStoppedError ||
		err instanceof VolumeInUseError ||
		err instanceof SeedBuildBusyError
	) {
		return reply.code(409).send({ code: err.code, message: err.message });
	}
	if (err instanceof IncusError) {
		const status = ERROR_STATUS[err.code] ?? 500;
		return reply.code(status).send({ code: err.code, message: err.message });
	}
	// The controller is reachable on loopback only and answers the worker, so
	// the real message is safe here and the request logging hook records it.
	return reply.code(500).send({
		code: "OPERATION_FAILED",
		message: err instanceof Error ? err.message : "unexpected error",
	});
}
