import {
	PROCESS_SIGNAL_BUDGET_MS,
	PROCESS_SIGNAL_REPLY_GRACE_MS,
	PROCESS_STOP_WAIT_MS,
	type ProcessStopOutcome,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import { type Kysely, sql } from "kysely";
import { type ControllerClient, controllerErrorCode } from "./controller-client.js";
import { startLoop } from "./loop.js";

/** How often the worker looks for an administrator's stop request (ADR 0087). */
const PROCESS_STOP_TICK_MS = 1000;

/** Answered requests older than this are deleted. */
export const PROCESS_STOP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * A request is signalled only this soon after it was made, so the worker's
 * answer is written within `PROCESS_STOP_WAIT_MS` of the request, inside the
 * longer wait the API keeps (`STOP_WAIT_MS`); a later one is answered
 * "failed" unsent.
 */
export const PROCESS_STOP_START_WINDOW_MS =
	PROCESS_STOP_WAIT_MS - PROCESS_SIGNAL_BUDGET_MS - PROCESS_SIGNAL_REPLY_GRACE_MS;

/**
 * Serve every pending administrator stop once (ADR 0087): the controller
 * signals the process through Incus exec and says what the host then saw,
 * and that fixed outcome is written to the row. A request not started within
 * `PROCESS_STOP_START_WINDOW_MS` is answered "failed" without a signal.
 * Nothing from the workspace is stored or logged, and the agent is never asked.
 */
export async function serveProcessStops(
	db: Kysely<Database>,
	controller: ControllerClient,
	logger: Logger,
): Promise<number> {
	await db
		.deleteFrom("workspace_process_stops")
		.where(
			"requested_at",
			"<",
			sql<Date>`now() - make_interval(secs => ${PROCESS_STOP_MAX_AGE_MS / 1000})`,
		)
		.execute();
	const pending = await db
		.selectFrom("workspace_process_stops")
		.select("id")
		.where("done_at", "is", null)
		.execute();
	const served = await Promise.all(
		pending.map(({ id }) => serveOne(db, controller, logger, id)),
	);
	return served.filter(Boolean).length;
}

/**
 * Serve one request under a row lock held until its outcome is written, so a
 * later tick, or a second worker, skips it and never signals twice. Answers
 * whether this call served it. The lock holds one pooled connection for as
 * long as the controller takes (at most the budget and its grace), because the
 * table has no column to claim a row with and its outcome check forbids a
 * marker.
 */
async function serveOne(
	db: Kysely<Database>,
	controller: ControllerClient,
	logger: Logger,
	id: string,
): Promise<boolean> {
	return db.transaction().execute(async (trx) => {
		const row = await trx
			.selectFrom("workspace_process_stops as s")
			.innerJoin("workspaces as w", "w.id", "s.workspace_id")
			.select([
				"s.workspace_id",
				"s.pid",
				"s.start_ticks",
				"s.signal",
				"w.state",
				"w.incus_instance_name",
				sql<boolean>`s.requested_at > now() - make_interval(secs => ${
					PROCESS_STOP_START_WINDOW_MS / 1000
				})`.as("fresh"),
			])
			.where("s.id", "=", id)
			.where("s.done_at", "is", null)
			.forUpdate("s")
			.skipLocked()
			.executeTakeFirst();
		if (!row) return false;
		let outcome: ProcessStopOutcome = "failed";
		if (row.fresh && row.state === "running" && row.incus_instance_name) {
			try {
				({ outcome } = await controller.signalProcess(
					row.incus_instance_name,
					row.pid,
					{
						startTicks: Number(row.start_ticks),
						signal: row.signal,
					},
				));
			} catch (e) {
				logger.warn(
					{ workspaceId: row.workspace_id, errorCode: controllerErrorCode(e) },
					"process stop failed",
				);
			}
		}
		await trx
			.updateTable("workspace_process_stops")
			.set({ outcome, done_at: sql`now()` })
			.where("id", "=", id)
			.execute();
		return true;
	});
}

/**
 * Look for stop requests about once a second. Each tick starts without
 * waiting for the last, so one slow stop never holds up another; the row
 * locks keep two ticks off the same request. Errors are logged, never thrown.
 */
export function startProcessStops(options: {
	db: Kysely<Database>;
	controller: ControllerClient;
	logger: Logger;
}): () => void {
	const { db, controller, logger } = options;
	return startLoop(
		"process stop",
		logger,
		async () => {
			void serveProcessStops(db, controller, logger).catch((e: unknown) =>
				logger.error({ error: errorMessage(e) }, "process stop loop error"),
			);
		},
		PROCESS_STOP_TICK_MS,
	);
}
