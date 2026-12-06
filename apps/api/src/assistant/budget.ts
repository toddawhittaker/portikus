import type { Database } from "@portikus/db";
import type { Kysely } from "kysely";
import type { ModelError, ModelErrorCode, StepRequest } from "../ai/model.js";
import type { AiSettings, ReadyAiSettings } from "../ai/settings.js";
import { recordUsage, type StepUsage, usedThisMonth } from "../ai/usage.js";
import { addTokens, tokensUsed } from "./store.js";

/**
 * The assistant's limits (SPEC.md section 20.4), counted in code from each
 * reply's usage: steps per message, the conversation's token budget and the
 * site's monthly cap.
 */

/** Model steps one person's message may lead to, approvals included. */
export const MAX_STEPS_PER_MESSAGE = 12;

export type SpentLimit = "monthly-cap" | "conversation";

export const LIMIT_TEXT: Record<SpentLimit | "steps", string> = {
	"monthly-cap":
		"I have to stop here: the site has used this month's token allowance for the assistant. It works again next month, or an administrator can raise the allowance.",
	conversation:
		"I have to stop here: this conversation has used its token budget. Start a new conversation to go on.",
	steps: `I stopped after ${MAX_STEPS_PER_MESSAGE} steps for one message. Tell me if you want me to go on.`,
};

/**
 * The one admission check every paid model call passes just before it
 * starts: false once this month's tokens reach the cap. Calls already
 * running may finish past it; the provider's spending limit is the hard
 * stop (SPEC.md section 20.5, "The cap").
 */
export async function admitPaidCall(
	db: Kysely<Database>,
	settings: Pick<AiSettings, "monthlyTokenCap">,
): Promise<boolean> {
	return (await usedThisMonth(db)) < settings.monthlyTokenCap;
}

/** How a paid call ended, as `collectStep` and the assistant loop record it. */
export type CallEnd = {
	usage: StepUsage | null;
	/** Whether the server sent anything at all. */
	started: boolean;
	error: ModelError | null;
};

// Failures before the provider took the request: a refused or failed
// connection, or a refused key. The provider bills nothing for them.
const NEVER_SENT: ReadonlySet<ModelErrorCode> = new Set(["unreachable", "auth"]);

/**
 * What a call is charged: the usage its reply reported; nothing when it
 * never reached the provider, so a wrong key or a down server does not use
 * up the cap; otherwise (an interrupted or timed-out call, a failure
 * mid-reply, or a reply without figures) its maximum: the serialised
 * request's UTF-8 bytes as input, which no tokenizer exceeds, plus its
 * output limit (SPEC.md section 20.5, "The cap").
 */
export function chargeFor(end: CallEnd, request: StepRequest): StepUsage | null {
	if (end.usage) return end.usage;
	if (!end.started && end.error && NEVER_SENT.has(end.error.code)) return null;
	const { system, messages, tools, maxOutputTokens } = request;
	return {
		input: Buffer.byteLength(
			JSON.stringify({ system, messages, tools, maxOutputTokens }),
			"utf8",
		),
		output: maxOutputTokens,
		cacheRead: 0,
		cacheWrite: 0,
	};
}

/** Which limit is spent, if any, before the next step. */
export async function spentLimit(
	db: Kysely<Database>,
	conversationId: string,
	settings: Pick<ReadyAiSettings, "monthlyTokenCap" | "conversationTokenBudget">,
): Promise<SpentLimit | null> {
	if (!(await admitPaidCall(db, settings))) return "monthly-cap";
	if ((await tokensUsed(db, conversationId)) >= settings.conversationTokenBudget) {
		return "conversation";
	}
	return null;
}

/** Count one step's tokens on the conversation and in the site's daily usage. */
export async function chargeStep(
	db: Kysely<Database>,
	step: { conversationId: string; userId: string; model: string; usage: StepUsage },
): Promise<void> {
	await addTokens(db, step.conversationId, step.usage.input + step.usage.output);
	await recordUsage(db, {
		userId: step.userId,
		purpose: "assistant",
		model: step.model,
		usage: step.usage,
	});
}
