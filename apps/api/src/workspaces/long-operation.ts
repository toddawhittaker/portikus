import { randomUUID } from "node:crypto";
import {
	ApiError as ApiErrorBody,
	type ApiErrorCode,
	type Project,
	type ProjectOperation,
	type ProjectOperationKind,
} from "@portikus/contracts";
import type { FastifyBaseLogger, FastifyReply } from "fastify";
import { sendError } from "../http.js";

/**
 * Workspaces with a long project operation (clone, template, duplicate,
 * download) running right now. Clone and copy hold a request open for
 * minutes, and two at once on one workspace race over the same directories.
 * This is per API process; the pilot runs exactly one (ADR 0010).
 */
const longOperations = new Set<string>();

/**
 * Claim the one long-operation slot for a workspace. Returns false after
 * answering 409, so the caller just returns.
 */
export function claimLongOperation(workspaceId: string, reply: FastifyReply): boolean {
	if (!holdLongOperation(workspaceId)) {
		sendError(
			reply,
			409,
			"OPERATION_IN_PROGRESS",
			"Another project operation is already running on this workspace.",
		);
		return false;
	}
	return true;
}

/** Claim the long-operation slot without answering; false when it is already held. */
export function holdLongOperation(workspaceId: string): boolean {
	if (longOperations.has(workspaceId)) return false;
	longOperations.add(workspaceId);
	return true;
}

/** Give the long-operation slot back. */
export function releaseLongOperation(workspaceId: string): void {
	longOperations.delete(workspaceId);
}

/** How long a finished operation stays readable, so a reload still finds it. */
export const FINISHED_OPERATION_KEEP_MS = 5 * 60_000;

interface OperationRecord {
	operation: ProjectOperation;
	/** Two requests with the same key are the same request sent twice. */
	key: string;
}

/** Each workspace's current or most recent operation; per process (ADR 0010). */
const operations = new Map<string, OperationRecord>();

/**
 * Collects what a route would have answered, so the slow half of a request
 * can keep its existing `sendError` calls and their texts unchanged.
 */
class OperationReply {
	statusCode = 200;
	body: unknown = undefined;
	status(code: number): this {
		this.statusCode = code;
		return this;
	}
	code(code: number): this {
		return this.status(code);
	}
	header(): this {
		return this;
	}
	send(body?: unknown): this {
		this.body = body;
		return this;
	}
	/** Typed as the Fastify reply the shared helpers take; they only use the methods above. */
	asReply(): FastifyReply {
		return this as unknown as FastifyReply;
	}
}

/**
 * For tests only: the workspaces that hold the long-operation slot right
 * now. Read-only; a test fixture that reuses workspace IDs checks that none
 * of its workspaces are left holding it.
 */
export function heldLongOperationIdsForTests(): string[] {
	return [...longOperations];
}

/**
 * For tests only: drop a finished operation's record, which this module
 * keeps for five minutes. A test fixture that reuses workspace IDs calls it
 * so the next case does not read the last case's record. A running
 * operation is left alone, and so is reported by the fixture's check.
 */
export function forgetFinishedOperationForTests(workspaceId: string): void {
	if (operations.get(workspaceId)?.operation.state !== "running") {
		operations.delete(workspaceId);
	}
}

/** The workspace's current or most recent operation, or null. */
export function currentOperation(workspaceId: string): ProjectOperation | null {
	return operations.get(workspaceId)?.operation ?? null;
}

/** The running operation that `key` names, so a repeated request joins it. */
export function runningOperation(
	workspaceId: string,
	key: string,
): ProjectOperation | null {
	const record = operations.get(workspaceId);
	if (record?.operation.state !== "running" || record.key !== key) return null;
	return record.operation;
}

type OperationInput = {
	workspaceId: string;
	key: string;
	kind: ProjectOperationKind;
	projectId: string | null;
	pointId: string | null;
	log: FastifyBaseLogger;
};

/** A recorded operation whose work has not started yet. */
export interface ClaimedOperation {
	operation: ProjectOperation;
	/** Run `work` in the background; see startOperation. */
	start(work: (reply: FastifyReply) => Promise<Project | null>): ProjectOperation;
}

/**
 * Join the running operation `key` names, answering 202 with it, or claim the
 * workspace's long-operation slot and record a new operation in the same
 * step, so a repeat sent while the caller still checks things joins it
 * instead of meeting a held slot. Null after answering (202 to join, 409
 * when another operation holds the slot).
 */
export function claimOperation(
	input: OperationInput,
	reply: FastifyReply,
): ClaimedOperation | null {
	const same = runningOperation(input.workspaceId, input.key);
	if (same) {
		// The caller returns the reply when this answers null.
		void reply.status(202).send(same);
		return null;
	}
	if (!claimLongOperation(input.workspaceId, reply)) return null;
	return recordOperation(input);
}

/** Why a checked claim's checks refused the request. */
export type CheckRefusal = { status: number; code: ApiErrorCode; message: string };

/** How a checked claim's checks ended, for a repeat that arrived while they ran. */
type CheckOutcome = { operation: ProjectOperation } | CheckRefusal;

/** Claims holding the slot before their checks end, by workspace and key. */
const checkingClaims = new Map<string, Promise<CheckOutcome>>();

/**
 * Join the running operation `key` names, or the checks a repeat of it is
 * running; otherwise claim the slot, run `checks` while holding it so
 * maintenance cannot slip in between, then start `work` (see
 * startOperation) and answer 202. A refusal from `checks` is a plain error,
 * not a recorded operation: recording it would replace the workspace's last
 * finished one and show the student a second failure toast on reload. A
 * refusal or a throw gives the slot back and answers any waiting repeat the
 * same way, a throw as a 500.
 */
export async function claimCheckedOperation(
	input: OperationInput,
	reply: FastifyReply,
	checks: () => Promise<CheckRefusal | null>,
	work: (reply: FastifyReply) => Promise<Project | null>,
): Promise<FastifyReply> {
	const same = runningOperation(input.workspaceId, input.key);
	if (same) return reply.status(202).send(same);
	const checkKey = `${input.workspaceId}:${input.key}`;
	const checking = checkingClaims.get(checkKey);
	if (checking) return answer(reply, await checking);
	if (!claimLongOperation(input.workspaceId, reply)) return reply;
	let settle: (outcome: CheckOutcome) => void = () => {};
	checkingClaims.set(
		checkKey,
		new Promise((resolve) => {
			settle = resolve;
		}),
	);
	let outcome: CheckOutcome;
	try {
		const refused = await checks();
		if (refused) releaseLongOperation(input.workspaceId);
		outcome = refused ?? { operation: startOperation(input, work) };
	} catch (error) {
		releaseLongOperation(input.workspaceId);
		checkingClaims.delete(checkKey);
		settle({ status: 500, ...UNEXPECTED });
		throw error;
	}
	checkingClaims.delete(checkKey);
	settle(outcome);
	return answer(reply, outcome);
}

function answer(reply: FastifyReply, outcome: CheckOutcome): FastifyReply {
	if ("operation" in outcome) return reply.status(202).send(outcome.operation);
	return sendError(reply, outcome.status, outcome.code, outcome.message);
}

/**
 * Run `work` in the background. The caller already holds the workspace's
 * long-operation slot; it is released when the work ends. `work` answers on
 * the reply it is given as the route used to: a 4xx or 5xx answer is the
 * operation's failure, anything else its success with the project returned.
 */
export function startOperation(
	input: OperationInput,
	work: (reply: FastifyReply) => Promise<Project | null>,
): ProjectOperation {
	return recordOperation(input).start(work);
}

function recordOperation(input: OperationInput): ClaimedOperation {
	const operation: ProjectOperation = {
		id: randomUUID(),
		kind: input.kind,
		state: "running",
		projectId: input.projectId,
		pointId: input.pointId,
		startedAt: new Date().toISOString(),
		finishedAt: null,
		project: null,
		error: null,
	};
	const record: OperationRecord = { operation, key: input.key };
	operations.set(input.workspaceId, record);
	const ended = () => {
		releaseLongOperation(input.workspaceId);
		setTimeout(() => {
			if (operations.get(input.workspaceId) === record) {
				operations.delete(input.workspaceId);
			}
		}, FINISHED_OPERATION_KEEP_MS).unref();
	};
	return {
		operation,
		start(work) {
			const reply = new OperationReply();
			void work(reply.asReply())
				.then((project) => {
					const failed = ApiErrorBody.safeParse(reply.body);
					if (reply.statusCode >= 400) {
						finish(record, {
							state: "failed",
							error: failed.success
								? { status: reply.statusCode, ...failed.data }
								: { status: reply.statusCode, ...UNEXPECTED },
						});
					} else {
						finish(record, { state: "succeeded", project });
					}
				})
				.catch((error: unknown) => {
					input.log.error(
						{ workspaceId: input.workspaceId, kind: input.kind, err: error },
						"project operation failed unexpectedly",
					);
					finish(record, { state: "failed", error: { status: 500, ...UNEXPECTED } });
				})
				.finally(ended);
			return operation;
		},
	};
}

const UNEXPECTED = {
	code: "INTERNAL",
	message: "Something went wrong. Please try again.",
} as const;

function finish(record: OperationRecord, change: Partial<ProjectOperation>): void {
	record.operation = {
		...record.operation,
		...change,
		finishedAt: new Date().toISOString(),
	};
}
