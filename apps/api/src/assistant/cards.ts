import { hashSessionToken, isStaff } from "@portikus/auth";
import {
	type AssistantBatchInput,
	batchConfirmText,
	type ChatCardDecision,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import { z } from "zod";
import { type Operation, operationByName } from "../catalog/index.js";
import type { OperationInputValues } from "../catalog/run.js";
import { toolName } from "../mcp/server.js";
import { ROUTE_POLICY, stepUpNeedOf } from "../route-policy.js";
import { type StepUpState, stepUpState } from "../sessions/step-up.js";
import { BATCH_TOOL } from "./batch.js";
import { plainJson } from "./plain-json.js";
import type { StoredEvent } from "./store.js";

/**
 * Approval cards (SPEC.md sections 20.4 and 24.1), drawn by code from the
 * catalog entry and the checked inputs only, never from the model's words.
 * Approve or Deny, nothing that lasts beyond this one call.
 */

const APPROVE = "approve";
const DENY = "deny";

export type ApprovalRisk = "change" | "destructive";

/** What a person must type to approve: the operation's name, for a destructive call only. */
function confirmTextFor(operation: Operation): string | null {
	return operation.risk === "destructive" ? operation.name : null;
}

export function approvalCard(
	toolCallId: string,
	operation: Operation & { risk: ApprovalRisk },
	input: OperationInputValues,
	stepUp = false,
): Extract<StoredEvent, { type: "permission.requested" }> {
	const confirmText = confirmTextFor(operation);
	return {
		type: "permission.requested",
		id: toolCallId,
		toolName: toolName(operation),
		title: operation.description,
		input: plainJson(input),
		options: [
			{ id: APPROVE, label: "Approve", decision: "allowed" },
			{ id: DENY, label: "Deny", decision: "denied" },
		],
		risk: operation.risk,
		...(confirmText === null ? {} : { confirmText }),
		...(stepUp ? { stepUp: "window" as const } : {}),
	};
}

/**
 * The card for a batch: the operation's description as the title, the rows
 * as its input. A change batch asks for the row count; a destructive batch
 * asks for the operation's name, as a single destructive call does, so one
 * row is never approved by typing "1".
 */
export function batchCard(
	toolCallId: string,
	operation: Operation & { risk: ApprovalRisk },
	batch: AssistantBatchInput,
	stepUp = false,
): Extract<StoredEvent, { type: "permission.requested" }> {
	return {
		...approvalCard(toolCallId, operation, {}, stepUp),
		toolName: BATCH_TOOL,
		input: plainJson(batch),
		confirmText: batchConfirmText(batch, operation.risk),
	};
}

/**
 * The decision an answer makes. A destructive card counts as approved only
 * when the typed confirmation equals its text exactly; anything else denies.
 */
export function decide(
	answer: { optionId: string; confirmation?: string | undefined },
	confirmText: string | null,
): "approved" | "denied" {
	if (answer.optionId !== APPROVE) return "denied";
	if (confirmText !== null && answer.confirmation !== confirmText) return "denied";
	return "approved";
}

export function cardDecision(status: "approved" | "denied"): ChatCardDecision {
	return status === "approved" ? "allowed" : "denied";
}

/** What the model reads when a person denies a call. */
export const REFUSED_TEXT = JSON.stringify({
	code: "DENIED",
	message: "The person denied this call. It did not run.",
});

/** What the model reads when nobody answered a card in time. */
export const EXPIRED_TEXT = JSON.stringify({
	code: "EXPIRED",
	message: "Nobody answered the approval in time. It did not run.",
});

/** What the model reads when an approved call no longer passes its check before running. */
export const RECHECK_REFUSED_TEXT = JSON.stringify({
	code: "NOT_ALLOWED",
	message: "The person may no longer run this call. It did not run.",
});

/** What the socket hears when it approves a card another sign-in saw; the card stays open. */
export const OTHER_SESSION_TEXT =
	"This card was shown in another sign-in. Ask again here.";

/** Routes that check the step-up inside, only when the target is staff (SPEC.md section 5.3). */
const STAFF_TARGET_ROUTES = new Set([
	"POST /admin/invitations",
	"POST /admin/dex-users",
	"POST /admin/accounts/import",
	"POST /admin/users/:id/enable",
]);

const ENABLE_ROUTE = "POST /admin/users/:id/enable";

/** Whether running one call is a listed sensitive action (SPEC.md section 5.3). */
async function isStepUpAction(
	db: Kysely<Database>,
	operationName: string,
	input: OperationInputValues,
): Promise<boolean> {
	const found = operationByName(operationName);
	if (!found) return false;
	if (stepUpNeedOf(ROUTE_POLICY[found.key]) !== null) return true;
	if (!STAFF_TARGET_ROUTES.has(found.key)) return false;
	if (found.key === ENABLE_ROUTE) {
		const id = z.string().uuid().safeParse(input.path?.id);
		if (!id.success) return false;
		const target = await db
			.selectFrom("users")
			.select("role")
			.where("id", "=", id.data)
			.executeTakeFirst();
		return isStaff(target?.role);
	}
	const role = (input.body as { role?: unknown } | undefined)?.role;
	return role !== "student";
}

/**
 * Whether approving a card needs the session's step-up window: its call,
 * or any row of its batch, is a listed sensitive action.
 */
export async function cardNeedsStepUp(
	db: Kysely<Database>,
	operation: string,
	input: unknown,
): Promise<boolean> {
	if (operation !== BATCH_TOOL) {
		return isStepUpAction(db, operation, input as OperationInputValues);
	}
	const batch = input as AssistantBatchInput;
	for (const row of batch.rows) {
		if (await isStepUpAction(db, batch.operation, row as OperationInputValues))
			return true;
	}
	return false;
}

/** The step-up state of the session an assistant socket was opened with; a replaced token has none. */
export function socketStepUp(
	db: Kysely<Database>,
	sessionToken: string,
): Promise<StepUpState> {
	return stepUpState(db, hashSessionToken(sessionToken));
}

/** What the socket hears when an approval waits for a step-up proof; the card stays open. */
export const STEP_UP_TEXT =
	"Confirm it is you with your second factor, then approve again.";
