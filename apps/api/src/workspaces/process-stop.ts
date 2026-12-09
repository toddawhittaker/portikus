import { setTimeout as sleep } from "node:timers/promises";
import {
	PROCESS_STOP_WAIT_MS,
	ProcessStopErrorCode,
	type ProcessStopOutcome,
	ProcessStopRequest,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyBaseLogger, FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import type { ZodType } from "zod";
import { AgentCallError, type AgentClient } from "../agent-client.js";
import { PID_PATTERN, sendError } from "../http.js";
import { check, createCounter } from "../rate-limit.js";

/** Stops one person may ask for in a minute. Counted in this process (ADR 0010). */
export const PROCESS_STOPS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

/** The status each agent refusal keeps when passed on. */
const REFUSAL_STATUS: Record<ProcessStopErrorCode, number> = {
	PROCESS_NOT_FOUND: 404,
	PROCESS_CHANGED: 409,
	PROCESS_PROTECTED: 403,
};

// Shared by the student's and the administrator's stop, so "one stop at a
// time per workspace" (SPEC.md §18.3) holds across both. Monitor's tree
// stop and "Lower priority" count against the same lock and limit.
const stopping = new Set<string>();
const stops = createCounter(PROCESS_STOPS_PER_MINUTE, WINDOW_MS);

function overLimit(actorId: string): boolean {
	return !check(stops, actorId).allowed;
}

/** The pid from the path and the body, or null when either is invalid. */
export function parseProcessTarget<T>(
	rawPid: string,
	rawBody: unknown,
	schema: ZodType<T>,
): { pid: number; body: T } | null {
	const pid = PID_PATTERN.test(rawPid) ? Number(rawPid) : Number.NaN;
	const body = schema.safeParse(rawBody ?? {});
	if (!Number.isSafeInteger(pid) || pid > 2 ** 31 - 1 || !body.success) return null;
	return { pid, body: body.data };
}

/** The pid from the path and a single stop's body, or null when either is invalid. */
export function parseStop(
	rawPid: string,
	rawBody: unknown,
): { pid: number; body: ProcessStopRequest } | null {
	return parseProcessTarget(rawPid, rawBody, ProcessStopRequest);
}

/** What one process action writes to the audit log. Never the process's name. */
export interface ProcessAudit {
	action: string;
	metadata: Record<string, unknown>;
}

/**
 * Admit one process action under the shared rate limit and the "one action
 * per workspace at a time" lock (SPEC.md §18.3), or answer 429 or 409 and
 * return undefined. The caller must call the returned release when done.
 */
function claimStop(opts: {
	workspaceId: string;
	actorId: string;
	reply: FastifyReply;
	log: FastifyBaseLogger;
}): (() => void) | undefined {
	const { workspaceId, actorId, reply, log } = opts;
	if (overLimit(actorId)) {
		log.warn({ workspaceId }, "process stop rate limit reached");
		sendError(reply, 429, "RATE_LIMITED", "Too many stops just now. Wait a moment.");
		return undefined;
	}
	if (stopping.has(workspaceId)) {
		sendError(
			reply,
			409,
			"STOP_IN_PROGRESS",
			"A process in this workspace is already being stopped",
		);
		return undefined;
	}
	stopping.add(workspaceId);
	return () => stopping.delete(workspaceId);
}

/**
 * Sends one of the student's process actions through the agent's checked
 * routes and writes the audit row (SPEC.md §18.3, §24.11): the rate limit,
 * one action per workspace at a time, and the agent's refusals in our own
 * words. `after` runs in the audit row's transaction.
 */
export async function actThroughAgent<T>(opts: {
	db: Kysely<Database>;
	workspaceId: string;
	actorId: string;
	reply: FastifyReply;
	log: FastifyBaseLogger;
	call: () => Promise<T>;
	audit: (answer: T) => ProcessAudit;
	after?: (trx: Kysely<Database>, answer: T) => Promise<unknown>;
}): Promise<T | undefined> {
	const { db, workspaceId, actorId, reply, log } = opts;
	const release = claimStop(opts);
	if (!release) return undefined;
	let answer: T;
	try {
		answer = await opts.call();
	} catch (error) {
		const refusal =
			error instanceof AgentCallError
				? ProcessStopErrorCode.safeParse(error.code)
				: null;
		if (refusal?.success) {
			sendError(
				reply,
				REFUSAL_STATUS[refusal.data],
				refusal.data,
				STUDENT_REFUSAL[refusal.data],
			);
			return undefined;
		}
		if (!(error instanceof AgentCallError)) {
			log.error({ err: error }, "process stop failed");
		}
		sendError(reply, 502, "AGENT_UNAVAILABLE", "The workspace did not answer");
		return undefined;
	} finally {
		release();
	}
	const { action, metadata } = opts.audit(answer);
	await db.transaction().execute(async (trx) => {
		await recordAudit(trx, {
			actor: `user:${actorId}`,
			target: workspaceId,
			action,
			result: "ok",
			metadata,
		});
		if (opts.after) await opts.after(trx, answer);
	});
	return answer;
}

/**
 * Sends the student's stop through the agent's checked route and writes the
 * audit row (SPEC.md §18.3, §24.11). Nothing here names the process.
 */
export async function stopThroughAgent(opts: {
	db: Kysely<Database>;
	agent: AgentClient;
	workspaceId: string;
	actorId: string;
	pid: number;
	body: ProcessStopRequest;
	reply: FastifyReply;
	log: FastifyBaseLogger;
}): Promise<{ pid: number; exited: boolean } | undefined> {
	const { agent, pid, body } = opts;
	const signal = body.force ? "SIGKILL" : "SIGTERM";
	return actThroughAgent({
		...opts,
		call: () => agent.stopProcess(pid, body),
		audit: ({ exited }) => ({
			action: "workspace.process_stopped",
			metadata: { pid, signal, exited },
		}),
	});
}

/** How often the API reads the stop request row while it waits. */
export const STOP_POLL_MS = 200;

/** Room left over for clock skew and a slow write, beyond the worker's last possible answer. */
export const STOP_WAIT_MARGIN_MS = 2000;

/**
 * How long the API waits for the worker's answer. The worker starts a request
 * within the start window of its being made, then waits the controller's
 * `PROCESS_SIGNAL_BUDGET_MS` and the reply grace after it, so its last possible
 * answer is `PROCESS_STOP_WAIT_MS` after the request. The API reads the row
 * once per `STOP_POLL_MS` and keeps a margin on top, so a stop the host carried
 * out is never reported as unanswered.
 */
export const STOP_WAIT_MS = PROCESS_STOP_WAIT_MS + STOP_POLL_MS + STOP_WAIT_MARGIN_MS;

/** The answer the worker wrote for a stop request, or null when it never came. */
async function awaitOutcome(
	db: Kysely<Database>,
	id: string,
	waitMs: number,
): Promise<ProcessStopOutcome | null> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const row = await db
			.selectFrom("workspace_process_stops")
			.select("outcome")
			.where("id", "=", id)
			.executeTakeFirst();
		if (row?.outcome) return row.outcome;
		if (Date.now() >= deadline) return null;
		await sleep(STOP_POLL_MS);
	}
}

/**
 * An administrator's stop (ADR 0087; SPEC.md §20.1, §24.11). The API writes a
 * request row and waits for the worker, which has the controller send the
 * signal through Incus exec and judge the result from the host's /proc. The
 * agent is never asked, so nothing the student controls decides the answer.
 * The audit row records the host's observation; `onExited` runs in its
 * transaction only when the host saw the process end.
 */
export async function stopFromHost(opts: {
	db: Kysely<Database>;
	workspaceId: string;
	actorId: string;
	pid: number;
	body: ProcessStopRequest;
	reply: FastifyReply;
	log: FastifyBaseLogger;
	onExited?: (trx: Kysely<Database>) => Promise<unknown>;
}): Promise<{ pid: number; exited: boolean } | undefined> {
	const { db, workspaceId, actorId, pid, body, reply, onExited } = opts;
	const release = claimStop(opts);
	if (!release) return undefined;
	const signal = body.force ? "SIGKILL" : "SIGTERM";
	let outcome: ProcessStopOutcome | null;
	try {
		const { id } = await db
			.insertInto("workspace_process_stops")
			.values({
				workspace_id: workspaceId,
				pid,
				start_ticks: body.startTicks,
				signal,
				requested_by: actorId,
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		outcome = await awaitOutcome(db, id, STOP_WAIT_MS);
	} finally {
		release();
	}
	const refusal = outcome ? HOST_REFUSAL[outcome] : undefined;
	if (refusal) {
		sendError(reply, REFUSAL_STATUS[refusal], refusal, HOST_REFUSAL_MESSAGE[refusal]);
		return undefined;
	}
	if (outcome !== "exited" && outcome !== "running") {
		// A signal may have gone out before the worker failed or went quiet, so
		// the attempt is audited too (SPEC.md 24.11). The row names no process.
		await recordAudit(db, {
			actor: `user:${actorId}`,
			target: workspaceId,
			action: "workspace.process_stopped",
			result: outcome === null ? "no_answer" : "failed",
			metadata: {
				pid,
				signal,
				exited: outcome === null ? null : false,
				source: "host",
			},
		});
		sendError(
			reply,
			502,
			"CONTROLLER_UNAVAILABLE",
			`The process could not be stopped. ${USE_WORKSPACE_STOP}`,
		);
		return undefined;
	}
	const exited = outcome === "exited";
	await db.transaction().execute(async (trx) => {
		await recordAudit(trx, {
			actor: `user:${actorId}`,
			target: workspaceId,
			action: "workspace.process_stopped",
			result: "ok",
			metadata: { pid, signal, exited, source: "host" },
		});
		if (exited && onExited) await onExited(trx);
	});
	return { pid, exited };
}

/** The workspace's own Stop goes through the controller and always works (SPEC.md §18.3). */
const USE_WORKSPACE_STOP = "Stop the whole workspace with Stop instead.";

/** Our own wording for the agent's refusals, so nothing it wrote reaches the browser. */
const STUDENT_REFUSAL: Record<ProcessStopErrorCode, string> = {
	PROCESS_NOT_FOUND: "That process has already stopped.",
	PROCESS_CHANGED: "That process ID now belongs to a different program.",
	PROCESS_PROTECTED: "This process cannot be stopped here.",
};

/** What the host's answer for a process that cannot be stopped means as a refusal. */
const HOST_REFUSAL: Partial<Record<ProcessStopOutcome, ProcessStopErrorCode>> = {
	not_found: "PROCESS_NOT_FOUND",
	changed: "PROCESS_CHANGED",
	protected: "PROCESS_PROTECTED",
};

/** An administrator's refusals, ours too, but pointing to the workspace's Stop when protected. */
const HOST_REFUSAL_MESSAGE: Record<ProcessStopErrorCode, string> = {
	...STUDENT_REFUSAL,
	PROCESS_PROTECTED: `Portikus protects this process. ${USE_WORKSPACE_STOP}`,
};
