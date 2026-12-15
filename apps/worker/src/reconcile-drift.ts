// Steps 4 and 5 of a sweep: drift from the controller's list() and stale starting or stopping rows (ADR 0006).
import { STOP_FAILED_ERROR_CODE, type WorkspaceState } from "@portikus/contracts";
import { recordAudit } from "@portikus/db";
import type { ControllerClient } from "./controller-client.js";
import {
	afterMovedToStopping,
	casUpdate,
	clearGuardAtStop,
	endOpenTerminals,
	inFlightIds,
	startedNow,
	toControllerError,
	userMessage,
} from "./lifecycle.js";
import type { SweepContext, SweepResult } from "./reconcile.js";

const INSTANCE_MISSING_MESSAGE =
	"Your workspace instance no longer exists. Please contact your administrator.";

type ListedInstance = Awaited<ReturnType<ControllerClient["list"]>>[number];

interface TrackedRow {
	id: string;
	incus_instance_name: string;
	state: WorkspaceState;
	desired_state: string;
	agent_address: string | null;
	error_code: string | null;
}

interface DriftAudit {
	action: string;
	result: "ok" | "failed";
	metadata?: Record<string, unknown>;
}

/**
 * Move a row from one state to another, close its open terminals when asked,
 * and write its audit row in one transaction, so no sweep can leave the row
 * changed without its audit row (SPEC.md section 24.11). False when the row
 * had moved on, and then nothing is written.
 */
async function moveAndAudit(
	ctx: SweepContext,
	id: string,
	fromState: WorkspaceState,
	updates: Parameters<typeof casUpdate>[3],
	audit: DriftAudit,
	endTerminals: boolean,
): Promise<boolean> {
	const { db, now } = ctx;
	const moved = await db.transaction().execute(async (trx) => {
		const updated = await casUpdate(trx, id, fromState, updates, now);
		if (!updated) return false;
		if (endTerminals) await endOpenTerminals(trx, id, now);
		await recordAudit(trx, { actor: "worker", target: id, ...audit });
		return true;
	});
	if (moved) ctx.transitions++;
	return moved;
}

/** Step 4: the instance the row tracks is gone (SPEC §25.4). */
async function resolveMissingInstance(
	ctx: SweepContext,
	ws: TrackedRow,
): Promise<void> {
	const { db, record } = ctx;
	// An error row with no instance keeps its error, but its old address may be leased elsewhere.
	if (ws.state === "error") {
		if (ws.agent_address !== null) {
			await db
				.updateTable("workspaces")
				.set({ agent_address: null })
				.where("id", "=", ws.id)
				.execute();
		}
		return;
	}

	// Say so instead of reporting a state that cannot be true.
	const moved = await moveAndAudit(
		ctx,
		ws.id,
		ws.state,
		{
			state: "error",
			error_code: "INSTANCE_MISSING",
			error_message: INSTANCE_MISSING_MESSAGE,
			shutdown_deadline: null,
			disconnected_at: null,
		},
		{
			action: "workspace.instance_missing",
			result: "failed",
			metadata: { instanceName: ws.incus_instance_name },
		},
		true,
	);
	if (moved) {
		await clearGuardAtStop(db, ws.id);
		record(ws.id, "instance missing");
	}
}

/** Step 4: keep the recorded agent address in step with the instance. */
async function syncAgentAddress(
	ctx: SweepContext,
	ws: TrackedRow,
	inst: ListedInstance,
): Promise<void> {
	// The controller reads the address from the host's DHCP lease (SPEC.md 23.5).
	// With no lease, or more than one, there is no address to trust: an old
	// one may now be leased to another student's instance.
	const address = inst.ipv4;
	if (address !== ws.agent_address) {
		await ctx.db
			.updateTable("workspaces")
			.set({ agent_address: address })
			.where("id", "=", ws.id)
			.execute();
	}
}

/**
 * Move a row whose instance is stopped to stopped: end its terminals, clear
 * its guard state and audit it. Nothing happens if the row moved on.
 */
async function markObservedStopped(
	ctx: SweepContext,
	id: string,
	fromState: "running" | "stopping",
	recordText: string,
	audit: { action: string; metadata?: Record<string, unknown> },
): Promise<void> {
	const moved = await moveAndAudit(
		ctx,
		id,
		fromState,
		{ state: "stopped", shutdown_deadline: null, disconnected_at: null },
		{ ...audit, result: "ok" },
		true,
	);
	if (!moved) return;
	await clearGuardAtStop(ctx.db, id);
	ctx.record(id, recordText);
}

/** Step 4: a running or stopped row whose instance says otherwise. */
async function resolveDrift(
	ctx: SweepContext,
	ws: TrackedRow,
	inst: ListedInstance,
): Promise<void> {
	const { db, now, record } = ctx;
	// Drift: row says running but instance is Stopped.
	if (ws.state === "running" && inst.status === "Stopped") {
		await markObservedStopped(ctx, ws.id, "running", "observed stopped", {
			action: "workspace.observed_stopped",
		});
	}

	// Drift: row says stopped but instance is Running.
	if (ws.state === "stopped" && inst.status === "Running") {
		const moved = await moveAndAudit(
			ctx,
			ws.id,
			"stopped",
			{ state: "running", ...startedNow(now) },
			{ action: "workspace.observed_running", result: "ok" },
			false,
		);
		if (moved) record(ws.id, "observed running");
	}
	// Stop on an errored workspace whose instance still runs (SPEC.md §6.5).
	// A failed stop is tried once per Stop; the student's next Stop clears it.
	if (
		ws.state === "error" &&
		ws.desired_state === "stopped" &&
		ws.error_code !== STOP_FAILED_ERROR_CODE &&
		inst.status === "Running"
	) {
		// Inline so a Start pressed since the read wins over this stop.
		const updated = await db
			.updateTable("workspaces")
			.set({
				state: "stopping",
				error_code: null,
				error_message: null,
				updated_at: now.toISOString(),
			})
			.where("id", "=", ws.id)
			.where("state", "=", "error")
			.where("desired_state", "=", "stopped")
			.returning("id")
			.executeTakeFirst();
		if (updated) await afterMovedToStopping(ctx, ws, "stop errored instance");
	}
}

/** Step 5: resolve a stale starting row. */
async function resolveStarting(
	ctx: SweepContext,
	ws: TrackedRow,
	inst: ListedInstance,
): Promise<void> {
	const { now, record } = ctx;
	if (inst.status === "Running") {
		const moved = await moveAndAudit(
			ctx,
			ws.id,
			"starting",
			{ state: "running", ...startedNow(now) },
			{ action: "workspace.start", result: "ok", metadata: { resolvedFromList: true } },
			false,
		);
		if (moved) record(ws.id, "start resolved as running");
	} else if (inst.status === "Stopped") {
		const moved = await moveAndAudit(
			ctx,
			ws.id,
			"starting",
			{
				state: "error",
				error_code: "OPERATION_FAILED",
				error_message: userMessage("OPERATION_FAILED"),
			},
			{
				action: "workspace.start_failed",
				result: "failed",
				metadata: { resolvedFromList: true },
			},
			true,
		);
		if (moved) record(ws.id, "start resolved as failed");
	}
}

/** Step 5: resolve a stale stopping row. */
async function resolveStopping(
	ctx: SweepContext,
	ws: TrackedRow,
	inst: ListedInstance,
): Promise<void> {
	if (inst.status === "Stopped") {
		await markObservedStopped(ctx, ws.id, "stopping", "stop resolved as stopped", {
			action: "workspace.stop",
			metadata: {
				resolvedFromList: true,
			},
		});
	} else if (inst.status === "Running") {
		const moved = await moveAndAudit(
			ctx,
			ws.id,
			"stopping",
			{ state: "running" },
			{
				action: "workspace.observed_running",
				result: "ok",
				metadata: { resolvedFromList: true },
			},
			false,
		);
		if (moved) ctx.record(ws.id, "stop resolved as running");
	}
}

/** Steps 4 and 5 for one tracked row with no controller call in flight. */
async function reconcileTracked(
	ctx: SweepContext,
	ws: TrackedRow,
	instanceMap: Map<string, ListedInstance>,
): Promise<void> {
	const inst = instanceMap.get(ws.incus_instance_name);
	if (!inst) {
		await resolveMissingInstance(ctx, ws);
		return;
	}
	await syncAgentAddress(ctx, ws, inst);
	await resolveDrift(ctx, ws, inst);
	if (ws.state === "starting") {
		await resolveStarting(ctx, ws, inst);
	}
	if (ws.state === "stopping") {
		await resolveStopping(ctx, ws, inst);
	}
}

/** Step 4: read list(), recording the start of an outage once (SPEC §25.4). */
async function listInstances(
	ctx: SweepContext,
	wasUnreachable: boolean,
): Promise<
	| { instances: ListedInstance[] }
	| { instances: null; refreshError: { code: string; message: string } }
> {
	try {
		return { instances: await ctx.controller.list() };
	} catch (e) {
		const err = toControllerError(e);
		if (!wasUnreachable) {
			ctx.log.error({ errorCode: err.code }, "controller unreachable");
			await recordAudit(ctx.db, {
				actor: "worker",
				target: "controller",
				action: "controller.unreachable",
				result: "failed",
				metadata: {
					errorCode: err.code,
				},
			});
		}
		return { instances: null, refreshError: { code: err.code, message: err.message } };
	}
}

/** Steps 4 and 5: reconcile drift from list() and resolve stale starting and stopping rows. */
export async function refreshFromList(
	ctx: SweepContext,
	lastRefreshAt: Date | null,
	controllerUnreachable: boolean,
): Promise<Omit<SweepResult, "transitions">> {
	const { db, config, now } = ctx;
	// (4) Periodic drift reconciliation from list(). A refresh in the future
	// means the clock was stepped back, so it is stale too.
	const sinceRefresh =
		lastRefreshAt === null ? null : now.getTime() - lastRefreshAt.getTime();
	const shouldRefresh =
		sinceRefresh === null ||
		sinceRefresh < 0 ||
		sinceRefresh >= config.STATUS_REFRESH_SECONDS * 1000;
	if (!shouldRefresh) {
		return { lastRefreshAt, controllerUnreachable, refreshError: null };
	}

	// A call in flight, or one that ends while list() runs, leaves the list
	// older than the row, so those rows wait for the next refresh.
	const inFlightDuringList = new Set(inFlightIds());
	const listed = await listInstances(ctx, controllerUnreachable);
	if (listed.instances === null) {
		return {
			lastRefreshAt,
			controllerUnreachable: true,
			refreshError: listed.refreshError,
		};
	}

	// The API marks workspace state unconfirmed when this is older than two
	// minutes (SPEC.md 18.3).
	await db
		.updateTable("settings")
		.set({ controller_checked_at: now.toISOString() })
		.where("id", "=", 1)
		.execute();

	const instanceMap = new Map(listed.instances.map((i) => [i.name, i]));
	// Find rows that might be drifted.
	const tracked = await db
		.selectFrom("workspaces")
		.select([
			"id",
			"incus_instance_name",
			"state",
			"desired_state",
			"agent_address",
			"error_code",
		])
		.where("incus_instance_name", "is not", null)
		.where("state", "in", ["running", "stopped", "starting", "stopping", "error"])
		.execute();
	for (const ws of tracked) {
		if (!ws.incus_instance_name) continue;
		if (inFlightDuringList.has(ws.id)) continue;
		await reconcileTracked(
			ctx,
			{ ...ws, incus_instance_name: ws.incus_instance_name },
			instanceMap,
		);
	}

	// Only count a refresh that actually happened.
	return { lastRefreshAt: now, controllerUnreachable: false, refreshError: null };
}
