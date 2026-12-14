import { randomBytes } from "node:crypto";
import {
	type ControllerErrorCode,
	type CreateInstanceResponse,
	DEFAULT_TIMEZONE,
	type DesiredState,
	isSystemTimezone,
	type PendingOperation,
	type QuotaConfig,
	STOP_FAILED_ERROR_CODE,
	type StartInstanceResponse,
	type StopInstanceResponse,
	type WorkspaceState,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import { type Kysely, sql, type UpdateObject } from "kysely";
import type { ControllerClient } from "./controller-client.js";
import { ControllerClientError } from "./controller-client.js";
import { dockerStartConfig } from "./docker-start.js";
import { dockerGiBOf, recoveryGiBOf } from "./quota-defaults.js";
import type { ReconcileConfig, SweepContext } from "./reconcile.js";
import { MAX_START_RETRIES } from "./start-backoff.js";

/**
 * Leaves desired_state alone unless it is still 'restarting', so a
 * connect that arrives while a slow stop is in flight is not overwritten
 * by a value read before the stop began (SPEC.md §6.3).
 */
const settleRestarting = sql<DesiredState>`case when desired_state = 'restarting' then 'running' else desired_state end`;

/**
 * The desired state a stop the worker decides on its own leaves: a restart
 * still comes back up, anything else stays stopped (SPEC.md §6.4; ADR 0032).
 * Qualified by table name so it also reads the target row in an
 * `update workspaces ... from workspaces ws`.
 */
export const stopDesiredState = sql<DesiredState>`case when workspaces.desired_state = 'restarting' then 'running' else 'stopped' end`;

/** The columns a workspace state write may set. */
type WorkspaceUpdate = UpdateObject<Database, "workspaces">;

/** Maps controller error codes to user-friendly messages (SPEC section 28). */
export function userMessage(code: ControllerErrorCode): string {
	switch (code) {
		case "STORAGE_FULL":
			return "Your workspace could not start because its storage is full.";
		case "POOL_FULL":
			return "There is no room for a new workspace right now. Your administrator has been told.";
		case "IMAGE_NOT_FOUND":
			return "The workspace image is not available. Please contact your administrator.";
		case "TIMEOUT":
			return "The operation timed out. Please try again.";
		case "INCUS_UNAVAILABLE":
			return "The workspace infrastructure is temporarily unavailable. Please try again later.";
		default:
			return "An unexpected error occurred. Please try again or contact your administrator.";
	}
}

/** Normalise anything thrown by the controller client. */
export function toControllerError(e: unknown): ControllerClientError {
	return e instanceof ControllerClientError
		? e
		: new ControllerClientError("OPERATION_FAILED", String(e));
}

/**
 * Compare-and-set update: transitions a workspace from one state to
 * another only if the current state matches. Returns the updated row
 * or null if someone else changed it first.
 */
export async function casUpdate(
	db: Kysely<Database>,
	id: string,
	fromState: WorkspaceState,
	updates: WorkspaceUpdate,
	now: Date,
): Promise<{ id: string } | null> {
	const rows = await db
		.updateTable("workspaces")
		.set({
			...updates,
			...(updates.state === "error" ? { errored_at: now.toISOString() } : {}),
			updated_at: now.toISOString(),
		})
		.where("id", "=", id)
		.where("state", "=", fromState)
		.returning("id")
		.execute();
	return rows[0] ?? null;
}

/**
 * Mint a fresh agent token for a workspace and store it (ADR 0009; SPEC.md
 * section 23.5). Every start rotates the token, so a token that leaked from a
 * previous run is worthless. Never log or audit the returned value.
 */
async function rotateAgentToken(db: Kysely<Database>, id: string): Promise<string> {
	const token = randomBytes(32).toString("hex");
	await db
		.updateTable("workspaces")
		.set({ agent_token: token })
		.where("id", "=", id)
		.execute();
	return token;
}

/**
 * Mark every still-open terminal of a workspace as ended. Called from every
 * path that takes a workspace out of running (SPEC.md section 9.7).
 */
export async function endOpenTerminals(
	db: Kysely<Database>,
	workspaceId: string,
	now: Date,
): Promise<void> {
	await db
		.updateTable("terminals")
		.set({ ended_at: now.toISOString() })
		.where("workspace_id", "=", workspaceId)
		.where("ended_at", "is", null)
		.execute();
}

/**
 * Clear what the resource guard holds for a workspace that has stopped: the
 * throttle, the memory flag and the idle warning, auditing each cleared mark
 * with reason "stopped" (ADR 0032). Samples are kept so usage is remembered
 * across restarts, except that a cleared throttle drops the samples from
 * before it, so a restart after a throttle starts fresh. A held throttle
 * (SPEC.md §19.4) is kept, with its samples, and the next start passes its
 * allowance; otherwise the controller removes the allowance at the next start.
 * A network throttle never holds and deletes no samples (ADR 0089).
 */
export async function clearGuardAtStop(
	db: Kysely<Database>,
	id: string,
): Promise<void> {
	// The read is locked and each mark clears with its audit row, together (SPEC.md 24.11).
	await db.transaction().execute(async (trx) => {
		const before = await trx
			.selectFrom("workspaces")
			.select(["cpu_throttle", "memory_flag", "network_throttle"])
			.where("id", "=", id)
			.forUpdate()
			.executeTakeFirst();
		const held = before?.cpu_throttle?.held !== undefined;
		await trx
			.updateTable("workspaces")
			.set({
				...(held ? {} : { cpu_throttle: null }),
				memory_flag: null,
				network_throttle: null,
				idle_stop_at: null,
			})
			.where("id", "=", id)
			.execute();
		if (before?.network_throttle) {
			await recordAudit(trx, {
				actor: "worker",
				target: id,
				action: "workspace.network_throttle_lifted",
				result: "ok",
				metadata: { reason: "stopped" },
			});
		}
		if (before?.cpu_throttle && !held) {
			await trx
				.deleteFrom("workspace_usage_samples")
				.where("workspace_id", "=", id)
				.where("observed_at", "<=", new Date(before.cpu_throttle.at))
				.execute();
			await recordAudit(trx, {
				actor: "worker",
				target: id,
				action: "workspace.cpu_throttle_lifted",
				result: "ok",
				metadata: { reason: "stopped" },
			});
		}
		if (before?.memory_flag) {
			await recordAudit(trx, {
				actor: "worker",
				target: id,
				action: "workspace.memory_flag_cleared",
				result: "ok",
				metadata: { reason: "stopped" },
			});
		}
	});
}

/** A held throttle's allowance, so a start never runs at full speed (SPEC.md §19.4). */
async function heldAllowance(
	db: Kysely<Database>,
	id: string,
): Promise<string | undefined> {
	const row = await db
		.selectFrom("workspaces")
		.select("cpu_throttle")
		.where("id", "=", id)
		.executeTakeFirst();
	return row?.cpu_throttle?.held ? row.cpu_throttle.allowance : undefined;
}

/** A workspace that has just started counts as active, so it never starts idle (ADR 0032). */
export function startedNow(now: Date): WorkspaceUpdate {
	return { last_activity_at: now.toISOString(), idle_stop_at: null, start_retries: 0 };
}

/**
 * The zone the workspace's owner chose. Anything missing or no
 * longer a known zone name reads as the platform default, so a start is
 * never held up by a stored value.
 */
async function ownerTimezone(
	db: Kysely<Database>,
	workspaceId: string,
): Promise<string> {
	const row = await db
		.selectFrom("workspaces")
		.innerJoin("users", "users.id", "workspaces.owner_user_id")
		.select("users.editor_settings")
		.where("workspaces.id", "=", workspaceId)
		.executeTakeFirst();
	const stored = row?.editor_settings?.timezone;
	return isSystemTimezone(stored) ? stored : DEFAULT_TIMEZONE;
}

/** True for a failure that a later attempt may not hit: the controller was unreachable. */
function isTransient(err: ControllerClientError): boolean {
	return err.code === "INCUS_UNAVAILABLE";
}

type ProvisioningWorkspace = {
	id: string;
	incus_instance_name: string;
	error_code: string | null;
	quota_config: QuotaConfig | null;
};

/**
 * Create the Incus instance for a provisioning workspace and move it to
 * stopped, or to error if the create fails (SPEC.md §6.3). The controller
 * answers an existing instance with `created: false`, which is adopted like
 * a fresh one. Unreachable-controller failures are retried with backoff.
 * A full storage pool leaves the row in provisioning, to be tried again next
 * sweep (SPEC.md §20.1). Returns what happened for the debug line, or null if
 * the row moved on or nothing changed.
 */
export async function createWorkspace(
	db: Kysely<Database>,
	controller: ControllerClient,
	config: ReconcileConfig,
	ws: ProvisioningWorkspace,
	retryDelaysMs: readonly number[],
): Promise<string | null> {
	// A re-create keeps the sizes the row already has; the controller keeps a
	// larger existing volume and reports it back (SPEC.md §20.1).
	const request = {
		name: ws.incus_instance_name,
		homeGiB: ws.quota_config?.homeGiB ?? config.WORKSPACE_HOME_SIZE_GIB,
		dockerGiB: dockerGiBOf(ws.quota_config, config),
		recoveryGiB: recoveryGiBOf(ws.quota_config, config),
	};
	for (let attempt = 0; ; attempt++) {
		let result: CreateInstanceResponse;
		try {
			result = await controller.create(request);
		} catch (e) {
			const err = toControllerError(e);
			const delay = retryDelaysMs[attempt];
			if (isTransient(err) && delay !== undefined) {
				await new Promise((resolve) => setTimeout(resolve, delay));
				continue;
			}
			if (err.code === "POOL_FULL") return await refuseForFullPool(db, ws, err);
			return await markProvisionFailed(db, ws.id, err, attempt + 1);
		}
		// Outside the try: a database error here is not a failed create (SPEC.md §24.11).
		return await markProvisioned(db, ws.id, result, request.recoveryGiB, attempt + 1);
	}
}

/** Move a created or adopted instance's row to stopped and audit it. */
async function markProvisioned(
	db: Kysely<Database>,
	id: string,
	result: CreateInstanceResponse,
	recoveryGiB: number,
	attempts: number,
): Promise<string | null> {
	return db.transaction().execute(async (trx) => {
		const updated = await casUpdate(
			trx,
			id,
			"provisioning",
			{
				state: "stopped",
				image_version: result.imageFingerprint,
				quota_config: JSON.stringify({
					...result.quota,
					recoveryGiB,
				}),
				quota_applied: JSON.stringify(result.quota),
				error_code: null,
				error_message: null,
			},
			new Date(),
		);
		if (!updated) return null;
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.provisioned",
			result: "ok",
			metadata: {
				imageFingerprint: result.imageFingerprint,
				created: result.created,
				attempts,
			},
		});
		return result.created ? "created" : "adopted existing instance";
	});
}

/** Record a full storage pool on a row that stays in provisioning. */
async function refuseForFullPool(
	db: Kysely<Database>,
	ws: ProvisioningWorkspace,
	err: ControllerClientError,
): Promise<string | null> {
	// Audit only the first refusal, so a long wait is one row, not one per sweep.
	if (ws.error_code === "POOL_FULL") return null;
	return db.transaction().execute(async (trx) => {
		const refused = await casUpdate(
			trx,
			ws.id,
			"provisioning",
			{ error_code: err.code, error_message: userMessage(err.code) },
			new Date(),
		);
		if (!refused) return null;
		await recordAudit(trx, {
			actor: "worker",
			target: ws.id,
			action: "workspace.provision_refused",
			result: "refused",
			metadata: {
				errorCode: err.code,
			},
		});
		return "create refused: storage pool full";
	});
}

/** Move a row whose create failed to error and audit it. */
async function markProvisionFailed(
	db: Kysely<Database>,
	id: string,
	err: ControllerClientError,
	attempts: number,
): Promise<string | null> {
	return db.transaction().execute(async (trx) => {
		const updated = await casUpdate(
			trx,
			id,
			"provisioning",
			{
				state: "error",
				error_code: err.code,
				error_message: userMessage(err.code),
			},
			new Date(),
		);
		if (!updated) return null;
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.provision_failed",
			result: "failed",
			metadata: {
				errorCode: err.code,
				message: err.message,
				attempts,
			},
		});
		return "create failed";
	});
}

/**
 * The sweep's half of a start: move a workspace from `fromState` into
 * starting. `startInstance` then makes the controller call. Shared by the
 * stopped->running path and the retry-after-error path (SPEC.md §6.3).
 * Returns false if the row moved on first.
 */
export async function moveToStarting(
	db: Kysely<Database>,
	id: string,
	fromState: WorkspaceState,
	now: Date,
): Promise<boolean> {
	const moved = await casUpdate(
		db,
		id,
		fromState,
		{
			state: "starting",
			// A start out of error is an automatic retry; a start from stopped
			// is a first attempt (SPEC.md §6.3).
			start_retries: fromState === "error" ? sql<number>`start_retries + 1` : 0,
			error_code: null,
			error_message: null,
			desired_state: settleRestarting,
			// A restart is a fresh session: stale timers must not stop it again.
			disconnected_at: null,
			shutdown_deadline: null,
		},
		now,
	);
	return moved !== null;
}

/** Start a workspace already in starting, and move it to running or error. */
export async function startInstance(
	db: Kysely<Database>,
	controller: ControllerClient,
	config: ReconcileConfig,
	ws: {
		id: string;
		incus_instance_name: string;
		label: string;
		quota_config: QuotaConfig | null;
	},
	log: Logger,
	/** True when this is the last automatic retry (SPEC.md §6.3). */
	lastRetry: boolean,
): Promise<void> {
	// Rotate before the start call so the row always holds the token the
	// agent is about to be given.
	const agentToken = await rotateAgentToken(db, ws.id);

	let result: StartInstanceResponse;
	try {
		result = await controller.start(ws.incus_instance_name, {
			timeoutSeconds: config.START_TIMEOUT_SECONDS,
			agentToken,
			hostname: ws.label,
			previewHostSuffix: config.PREVIEW_SUFFIX,
			timezone: await ownerTimezone(db, ws.id),
			dockerGiB: dockerGiBOf(ws.quota_config, config),
			recoveryGiB: recoveryGiBOf(ws.quota_config, config),
			cpuAllowance: await heldAllowance(db, ws.id),
			docker: await dockerStartConfig(db),
		});
	} catch (e) {
		const err = toControllerError(e);
		const failed = await db.transaction().execute(async (trx) => {
			const moved = await casUpdate(
				trx,
				ws.id,
				"starting",
				{
					state: "error",
					error_code: err.code,
					error_message: userMessage(err.code),
				},
				new Date(),
			);
			await recordAudit(trx, {
				actor: "worker",
				target: ws.id,
				action: "workspace.start_failed",
				result: "failed",
				metadata: {
					errorCode: err.code,
					message: err.message,
				},
			});
			return moved;
		});
		if (failed && lastRetry) {
			log.warn(
				{ workspaceId: ws.id, retries: MAX_START_RETRIES, errorCode: err.code },
				"no more automatic start retries",
			);
		}
		return;
	}
	// Outside the try: a database error here is not a failed start (SPEC.md §24.11).
	await db.transaction().execute(async (trx) => {
		const updated = await casUpdate(
			trx,
			ws.id,
			"starting",
			{ state: "running", agent_address: result.ipv4, ...startedNow(new Date()) },
			new Date(),
		);
		if (!updated) return;
		await recordAudit(trx, {
			actor: "worker",
			target: ws.id,
			action: "workspace.start",
			result: "ok",
			metadata: { ipv4: result.ipv4 },
		});
	});
}

/**
 * At most this many creates, starts and operations run at once across all
 * workspaces. Stops are outside the cap, so nothing holds them up (ADR 0034).
 */
const CONTROLLER_CONCURRENCY = 6;

/** Calls queued or running, by workspace id; the sweep leaves these rows alone. */
const inFlight = new Map<string, Promise<void>>();
let activeCalls = 0;
const waitingForSlot: Array<() => void> = [];

async function withSlot(call: () => Promise<void>): Promise<void> {
	if (activeCalls < CONTROLLER_CONCURRENCY) {
		activeCalls++;
	} else {
		await new Promise<void>((resolve) => waitingForSlot.push(resolve));
	}
	try {
		await call();
	} finally {
		// Hand the slot straight to the next waiter, so the count never dips.
		const next = waitingForSlot.shift();
		if (next) next();
		else activeCalls--;
	}
}

/** Ids of workspaces with a controller call queued or running. */
export function inFlightIds(): string[] {
	return [...inFlight.keys()];
}

/**
 * Record a workspace's call as in flight until it ends. The caller must
 * skip rows already in flight, so a row never gets two calls at once. On
 * worker exit the call is abandoned and the sweep resolves the row after
 * the restart, as after a crash.
 */
function track(id: string, what: string, log: Logger, call: () => Promise<void>): void {
	if (inFlight.has(id)) throw new Error(`workspace ${id} already has a call in flight`);
	const running = call()
		.catch((e: unknown) => {
			log.error(
				{ workspaceId: id, error: errorMessage(e) },
				`background ${what} failed`,
			);
		})
		.finally(() => {
			inFlight.delete(id);
		});
	inFlight.set(id, running);
}

/**
 * Run a create, start or operation without waiting for it, so one slow
 * call never delays another workspace (SPEC.md §6.5; ADR 0034).
 */
export function runInBackground(
	id: string,
	what: string,
	log: Logger,
	call: () => Promise<void>,
): void {
	track(id, what, log, () => withSlot(call));
}

/** Stop a workspace already in stopping, in the background and outside the cap. */
function stopInBackground(
	db: Kysely<Database>,
	controller: ControllerClient,
	config: ReconcileConfig,
	ws: { id: string; incus_instance_name: string | null },
	log: Logger,
): void {
	track(ws.id, "stop", log, () => doStop(db, controller, config, ws));
}

/**
 * What follows a sweep's move of a row from running to stopping: count it,
 * end its terminals (SPEC.md section 9.7) and send the stop. A row with no
 * instance has nothing to stop.
 */
export async function afterMovedToStopping(
	ctx: SweepContext,
	ws: { id: string; incus_instance_name: string | null },
	reason: string,
): Promise<void> {
	const { db, controller, config, now, log } = ctx;
	ctx.transitions++;
	ctx.record(ws.id, reason);
	await endOpenTerminals(db, ws.id, now);
	if (!ws.incus_instance_name) return;
	stopInBackground(db, controller, config, ws, log);
}

/** Wait for every call in flight to finish; for tests. */
export async function settleInFlight(): Promise<void> {
	await Promise.all(inFlight.values());
}

/**
 * Execute a stop on a workspace that is already in 'stopping' state.
 * Exported for tests that need to drive it directly.
 */
export async function doStop(
	db: Kysely<Database>,
	controller: ControllerClient,
	config: ReconcileConfig,
	ws: { id: string; incus_instance_name: string | null },
): Promise<void> {
	if (!ws.incus_instance_name) return;
	let result: StopInstanceResponse;
	try {
		result = await controller.stop(ws.incus_instance_name, config.STOP_TIMEOUT_SECONDS);
	} catch (e) {
		const err = toControllerError(e);
		await db.transaction().execute(async (trx) => {
			await casUpdate(
				trx,
				ws.id,
				"stopping",
				{
					state: "error",
					// The sweep does not retry a failed stop by itself (SPEC.md §6.5).
					error_code: STOP_FAILED_ERROR_CODE,
					error_message: userMessage(err.code),
				},
				// The stop may have taken minutes; stamp when it ended.
				new Date(),
			);
			await recordAudit(trx, {
				actor: "worker",
				target: ws.id,
				action: "workspace.stop_failed",
				result: "failed",
				metadata: {
					errorCode: err.code,
					message: err.message,
				},
			});
		});
		return;
	}
	// Outside the try: a database error here is not a failed stop (SPEC.md §24.11).
	await db.transaction().execute(async (trx) => {
		await casUpdate(
			trx,
			ws.id,
			"stopping",
			{
				state: "stopped",
				shutdown_deadline: null,
				desired_state: settleRestarting,
				disconnected_at: null,
			},
			// The stop may have taken minutes; stamp when it ended.
			new Date(),
		);
		// The stop happened, so record it even if another pass already
		// moved the row out of 'stopping' (SPEC.md §6.5).
		await recordAudit(trx, {
			actor: "worker",
			target: ws.id,
			action: "workspace.stop",
			result: "ok",
			metadata: { forced: result.forced },
		});
		if (result.forced) {
			await recordAudit(trx, {
				actor: "worker",
				target: ws.id,
				action: "workspace.force_stop",
				result: "ok",
			});
		}
	});
	await clearGuardAtStop(db, ws.id);
}

/** What the student sees when a replace fails after the home was touched (SPEC.md §28). */
export const REPLACE_FAILED_MESSAGE =
	"Your home folder could not be replaced. Please contact your administrator.";

/** What the student sees when a maintenance operation fails (SPEC.md §28). */
const OPERATION_FAILED_MESSAGE: Record<PendingOperation, string> = {
	"reset-docker":
		"Docker could not be reset. Please try again or contact your administrator.",
	rebuild: "The workspace could not be rebuilt. Please contact your administrator.",
	"rebuild-reset-docker":
		"The workspace could not be rebuilt. Please contact your administrator.",
	"replace-home": REPLACE_FAILED_MESSAGE,
};

/**
 * Run one maintenance operation on a stopped or errored workspace, clear it,
 * and audit the result (SPEC.md §16.4, §17.2, §24.11; ADR 0021). A failure
 * clears it too, so a broken controller is not retried every second, and
 * leaves the workspace in error with a message for the student. Each outcome
 * and its audit row commit together; if they cannot, the operation stays
 * pending and the next sweep runs it again (SPEC.md §24.11).
 */
export async function runOperation(
	db: Kysely<Database>,
	controller: ControllerClient,
	ws: {
		id: string;
		incus_instance_name: string;
		state: WorkspaceState;
		pending_operation: PendingOperation;
		pending_operation_by: string | null;
		dockerGiB: number;
	},
): Promise<void> {
	const clear = {
		pending_operation: null,
		pending_operation_at: null,
		pending_operation_by: null,
	};
	const isReset = ws.pending_operation === "reset-docker";
	const metadata = {
		operation: ws.pending_operation,
		requestedBy: ws.pending_operation_by,
	};
	let imageFingerprint: string | null = null;
	try {
		if (isReset) {
			await controller.resetDocker(ws.incus_instance_name, {
				dockerGiB: ws.dockerGiB,
			});
		} else {
			const result = await controller.rebuild(ws.incus_instance_name, {
				resetDocker: ws.pending_operation === "rebuild-reset-docker",
				dockerGiB: ws.dockerGiB,
			});
			imageFingerprint = result.imageFingerprint;
		}
	} catch (e) {
		const err = toControllerError(e);
		await db.transaction().execute(async (trx) => {
			await casUpdate(
				trx,
				ws.id,
				ws.state,
				{
					...clear,
					state: "error",
					error_code: err.code,
					error_message: OPERATION_FAILED_MESSAGE[ws.pending_operation],
				},
				new Date(),
			);
			await recordAudit(trx, {
				actor: "worker",
				target: ws.id,
				action: isReset ? "workspace.docker_reset_failed" : "workspace.rebuild_failed",
				result: "failed",
				metadata: { ...metadata, errorCode: err.code },
			});
		});
		return;
	}
	// Outside the try: a database error here is not a failed operation (SPEC.md §24.11).
	await db.transaction().execute(async (trx) => {
		await casUpdate(
			trx,
			ws.id,
			ws.state,
			{
				...clear,
				state: "stopped",
				error_code: null,
				error_message: null,
				...(imageFingerprint ? { image_version: imageFingerprint } : {}),
			},
			new Date(),
		);
		await recordAudit(trx, {
			actor: "worker",
			target: ws.id,
			action: isReset ? "workspace.docker_reset" : "workspace.rebuilt",
			result: "ok",
			metadata: imageFingerprint ? { ...metadata, imageFingerprint } : metadata,
		});
	});
}
