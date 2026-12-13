import { randomUUID } from "node:crypto";
import type { WebSocket } from "@fastify/websocket";
import { hashSessionToken } from "@portikus/auth";
import { type AssistantBatchInput, CloseCode } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { type Logger, looksLikeSecret, maskSecrets } from "@portikus/observability";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { accountEmailEnabled } from "../account-email/send.js";
import {
	type AiMessage,
	type ModelClient,
	ModelError,
	type StepRequest,
} from "../ai/model.js";
import {
	type OpenedModel,
	type ReadyAiSettings,
	unavailableMessage,
} from "../ai/settings.js";
import type { StepUsage } from "../ai/usage.js";
import { operationByName } from "../catalog/index.js";
import {
	type OperationInputValues,
	type RunCaller,
	runOperation,
} from "../catalog/run.js";
import { toolResult } from "../mcp/result.js";
import { allOk, BATCH_TOOL, resultsText, runRows } from "./batch.js";
import {
	chargeFor,
	chargeStep,
	LIMIT_TEXT,
	MAX_STEPS_PER_MESSAGE,
	spentLimit,
} from "./budget.js";
import {
	type ApprovalRisk,
	approvalCard,
	batchCard,
	cardDecision,
	cardNeedsStepUp,
	decide,
	EXPIRED_TEXT,
	OTHER_SESSION_TEXT,
	RECHECK_REFUSED_TEXT,
	REFUSED_TEXT,
	STEP_UP_TEXT,
	socketStepUp,
} from "./cards.js";
import type { AssistantHub } from "./hub.js";
import { plainJson } from "./plain-json.js";
import { expireApprovals } from "./retention.js";
import {
	APPROVAL_MS,
	type ApprovalRow,
	claimApproval,
	countPending,
	insertApproval,
	loadEvents,
	nameConversation,
	pendingApproval,
	type StoredEvent,
	touchConversation,
} from "./store.js";
import {
	assistantTools,
	type ResolvedCall,
	RUN_TOOL,
	readsUntrusted,
	resolveCall,
	systemPrompt,
	type ToolCaller,
	textOf,
} from "./tools.js";
import { asUntrustedData } from "./untrusted.js";

/**
 * The assistant's own loop (SPEC.md section 20.4): one model step at a time.
 * Read operations run at once as the person; a change or destructive one
 * stops at an approval card and the turn ends. Model messages are rebuilt
 * from the stored events before every step. Nothing from a prompt, reply,
 * tool input or result is logged; only ids, counts and codes. Every tool
 * result is stored with secret-shaped values masked, and a result that may
 * hold student text reaches the model between data markers (SPEC.md
 * section 20.5, "What the provider receives").
 */

/** Room for a long answer; a step that reaches it ends with what it has. */
const MAX_OUTPUT_TOKENS = 4096;

const BUSY_TEXT =
	"The assistant is still working on the last message. Wait for it, or stop it, before sending another.";
const ANSWER_FIRST_TEXT = "Answer the approval card first, then send your message.";
export const FAILED_TEXT = "Something went wrong, and the assistant stopped.";
export const SECRET_TEXT =
	"That looks like a secret. Type it into the form on the page; it was not sent.";
const NOT_FINISHED_TEXT = JSON.stringify({
	code: "INTERRUPTED",
	message: "This call did not finish.",
});

/** Who a turn runs for: the conversation, its owner's role, and the socket's session. */
export type TurnCaller = {
	conversationId: string;
	userId: string;
	tools: ToolCaller;
	run: Extract<RunCaller, { kind: "assistant" }>;
	/** The socket the frame came from, which alone hears a refusal of it. */
	socket: WebSocket;
	/** Whether the socket's session may still use the assistant, checked before each step. */
	allowed: () => Promise<boolean>;
};

export type LoopDeps = {
	app: FastifyInstance;
	db: Kysely<Database>;
	hub: AssistantHub;
	log: Logger;
	openModel: () => Promise<OpenedModel>;
};

/** Results our own code writes for a call that did not run; they hold no student text. */
const CODE_RESULTS = new Set([
	REFUSED_TEXT,
	EXPIRED_TEXT,
	RECHECK_REFUSED_TEXT,
	NOT_FINISHED_TEXT,
]);

type CallResult = { name: string; text: string; isError: boolean };

/** Each call's tool name and its whole result, from the stored events. */
function callResults(events: readonly StoredEvent[]): Map<string, CallResult> {
	const results = new Map<string, CallResult>();
	for (const event of events) {
		if (event.type === "tool.started") {
			results.set(event.id, { name: event.name, text: "", isError: false });
			continue;
		}
		const sofar =
			(event.type === "tool.output" || event.type === "tool.finished") &&
			results.get(event.id);
		if (!sofar) continue;
		if (event.type === "tool.output" && event.part.type === "text") {
			sofar.text += event.part.text;
		} else if (event.type === "tool.finished") {
			sofar.isError = event.isError;
		}
	}
	return results;
}

/** Whether a result may hold text that students wrote or their code produced. */
function isUntrusted(result: CallResult): boolean {
	return readsUntrusted(result.name) && !CODE_RESULTS.has(result.text);
}

/** Whether the conversation has stored a result that may hold student text. */
export function hasReadUntrusted(events: readonly StoredEvent[]): boolean {
	for (const result of callResults(events).values()) {
		if (isUntrusted(result) && result.text !== "") return true;
	}
	return false;
}

/** A stored result as the model reads it: masked, and between markers when untrusted. */
function modelText(result: CallResult): string {
	const text = maskSecrets(result.text);
	return isUntrusted(result) ? asUntrustedData(text) : text;
}

/**
 * The model's messages, rebuilt from the stored wire events: a person's
 * message, each step's text and tool calls, and the results of those calls.
 * A call with no result (a stopped turn) reads as not finished, since every
 * call needs one.
 */
export function rebuildMessages(events: readonly StoredEvent[]): AiMessage[] {
	const results = callResults(events);

	const messages: AiMessage[] = [];
	let step: Extract<AiMessage, { role: "assistant" }> | null = null;
	for (const event of events) {
		if (event.type === "message" && event.role === "user") {
			messages.push({ role: "user", text: event.markdown });
			step = null;
		} else if (event.type === "message") {
			step = { role: "assistant", text: event.markdown, toolCalls: [] };
			messages.push(step);
		} else if (event.type === "tool.started") {
			if (!step) {
				step = { role: "assistant", text: "", toolCalls: [] };
				messages.push(step);
			}
			step.toolCalls.push({ id: event.id, name: event.name, input: event.input });
		} else {
			// A step's calls are stored together right after its text.
			step = null;
		}
	}

	const finished = new Set(
		events.flatMap((event) => (event.type === "tool.finished" ? [event.id] : [])),
	);
	return messages.flatMap((message): AiMessage[] => {
		if (message.role !== "assistant" || message.toolCalls.length === 0)
			return [message];
		return [
			message,
			{
				role: "tool",
				results: message.toolCalls.map((call) => {
					const result = results.get(call.id);
					const done = result && (result.text !== "" || finished.has(call.id));
					return {
						id: call.id,
						name: call.name,
						...(done
							? { text: modelText(result), isError: result.isError }
							: { text: NOT_FINISHED_TEXT, isError: true }),
					};
				}),
			},
		];
	});
}

/** Model steps since the person's last message. */
function stepsSinceMessage(messages: readonly AiMessage[]): number {
	let steps = 0;
	for (let at = messages.length - 1; at >= 0; at--) {
		const message = messages[at];
		if (message?.role === "user") break;
		if (message?.role === "assistant") steps++;
	}
	return steps;
}

/** The tool block's title: the operation's description when the call names one. */
function callTitle(call: { name: string; input: unknown }, caller: ToolCaller): string {
	if (call.name === RUN_TOOL || call.name === BATCH_TOOL) {
		const name = (call.input as { operation?: unknown } | null)?.operation;
		const found = typeof name === "string" ? operationByName(name) : undefined;
		return found?.operation.description ?? call.name;
	}
	return (
		assistantTools(caller).named.get(call.name)?.operation.description ?? call.name
	);
}

type JsonInput = Extract<StoredEvent, { type: "tool.started" }>["input"];

function asJson(value: unknown): JsonInput {
	try {
		return plainJson(value ?? {});
	} catch {
		return {};
	}
}

type ToolCall = { id: string; name: string; input: unknown };

/** A change or destructive call, or a batch: it waits at a card. */
function waitsForPerson(resolved: ResolvedCall): boolean {
	if (resolved.kind === "answer") return false;
	return resolved.kind === "batch" || resolved.operation.risk !== "read";
}

type OpenModel = Extract<OpenedModel, { client: unknown }>;

type StepOutcome = {
	messageId: string;
	text: string;
	calls: ToolCall[];
	usage: StepUsage | null;
	/** Whether the server sent anything at all. */
	started: boolean;
	failure: ModelError | null;
};

export function createAssistantLoop(deps: LoopDeps) {
	const { app, db, hub, log } = deps;

	const emit = (id: string, event: StoredEvent) => hub.emit(id, event);
	/** Refuse a frame to the socket that sent it alone, and keep no record. */
	const refuse = (caller: TurnCaller, message: string) =>
		hub.tell(caller.conversationId, caller.socket, { type: "error", message });
	const say = (id: string, markdown: string) =>
		emit(id, { type: "message", id: randomUUID(), role: "assistant", markdown });
	const finish = (id: string, status: "done" | "interrupted" | "error") =>
		emit(id, { type: "turn.finished", status, at: Date.now() });
	/** A call's result, stored and sent with secret-shaped values masked (SPEC.md section 20.5). */
	const output = async (id: string, callId: string, text: string, isError: boolean) => {
		await emit(id, {
			type: "tool.output",
			id: callId,
			part: { type: "text", text: maskSecrets(text) },
		});
		await emit(id, { type: "tool.finished", id: callId, isError });
	};

	/** Run an operation as the socket's session and give the model the route's answer. */
	async function runAs(
		caller: TurnCaller,
		callId: string,
		operation: string,
		input: OperationInputValues,
	): Promise<void> {
		const result = toolResult(
			await runOperation(app, db, caller.run, operation, input),
		);
		await output(
			caller.conversationId,
			callId,
			textOf(result),
			result.isError === true,
		);
	}

	/** Run an approved batch's rows one at a time, each as its own call, and give the model the per-row table. */
	async function runBatchAs(
		caller: TurnCaller,
		callId: string,
		batch: AssistantBatchInput,
	): Promise<void> {
		const inputs = batch.rows as OperationInputValues[];
		const results = await runRows(inputs, (input) =>
			runOperation(app, db, caller.run, batch.operation, input),
		);
		await output(
			caller.conversationId,
			callId,
			resultsText(batch.operation, results),
			!allOk(results),
		);
	}

	/** Answer one call, run it, or draw its card. */
	async function handleCall(
		caller: TurnCaller,
		call: ToolCall,
		resolved: ResolvedCall,
	): Promise<void> {
		const id = caller.conversationId;
		if (resolved.kind === "answer") {
			await output(id, call.id, resolved.text, resolved.isError);
			return;
		}
		if (resolved.kind === "batch") {
			const risky = resolved.operation as typeof resolved.operation & {
				risk: ApprovalRisk;
			};
			await askApproval(
				caller,
				BATCH_TOOL,
				resolved.batch,
				risky.risk,
				batchCard(
					call.id,
					risky,
					resolved.batch,
					await asksStepUp(caller, BATCH_TOOL, resolved.batch),
				),
			);
			return;
		}
		const { operation, input } = resolved;
		if (operation.risk === "read") {
			await runAs(caller, call.id, operation.name, input);
			return;
		}
		const risky = operation as typeof operation & { risk: ApprovalRisk };
		await askApproval(
			caller,
			operation.name,
			input,
			risky.risk,
			approvalCard(
				call.id,
				risky,
				input,
				await asksStepUp(caller, operation.name, input),
			),
		);
	}

	/** Whether the card must say a step-up proof is needed: a listed action, for a session that owes proofs (SPEC.md section 5.3). */
	async function asksStepUp(
		caller: TurnCaller,
		operation: string,
		input: unknown,
	): Promise<boolean> {
		return (
			(await socketStepUp(db, caller.run.sessionToken)).owed &&
			(await cardNeedsStepUp(db, operation, input))
		);
	}

	/** An approval of a listed action while the session's window is closed; the card stays open. */
	async function stepUpLapsed(
		caller: TurnCaller,
		row: { operation: string; input: unknown },
	): Promise<boolean> {
		const state = await socketStepUp(db, caller.run.sessionToken);
		return (
			state.owed &&
			state.windowExpiresAt === null &&
			(await cardNeedsStepUp(db, row.operation, row.input))
		);
	}

	/**
	 * Store the pending approval as the card states it, bound to the socket's
	 * session, then show the card with its deadline and, after the
	 * conversation read text students wrote or their code produced, the note
	 * that says so (SPEC.md section 20.5, "Cards").
	 */
	async function askApproval(
		caller: TurnCaller,
		operation: string,
		input: unknown,
		risk: ApprovalRisk,
		card: ReturnType<typeof approvalCard>,
	): Promise<void> {
		const id = caller.conversationId;
		const drawnAt = await insertApproval(db, {
			conversationId: id,
			toolCallId: card.id,
			operation,
			input,
			risk,
			confirmText: card.confirmText ?? null,
			sessionId: hashSessionToken(caller.run.sessionToken),
		});
		const untrusted = hasReadUntrusted((await loadEvents(db, id)).map((e) => e.event));
		await emit(id, {
			...card,
			expiresAt: drawnAt.getTime() + APPROVAL_MS,
			...(untrusted ? { untrustedNote: true as const } : {}),
		});
	}

	/**
	 * Run an approved card after checking it again: the session may still use
	 * the assistant, and the operation and its stored input still resolve for
	 * the approver's role now. The route then checks the target as the
	 * session does (SPEC.md section 20.5, "Cards").
	 */
	async function runApproved(caller: TurnCaller, row: ApprovalRow): Promise<void> {
		const id = caller.conversationId;
		const call =
			row.operation === BATCH_TOOL
				? { name: BATCH_TOOL, input: row.input }
				: { name: RUN_TOOL, input: { operation: row.operation, input: row.input } };
		const resolved = (await caller.allowed()) ? resolveCall(call, caller.tools) : null;
		if (resolved === null || resolved.kind === "answer") {
			await output(id, row.tool_call_id, RECHECK_REFUSED_TEXT, true);
		} else if (resolved.kind === "batch") {
			await runBatchAs(caller, row.tool_call_id, resolved.batch);
		} else {
			await runAs(caller, row.tool_call_id, resolved.operation.name, resolved.input);
		}
	}

	/** Why the turn must stop before another step, as the text to say; null to go on. */
	async function stopBeforeStep(
		id: string,
		messages: readonly AiMessage[],
		settings: ReadyAiSettings,
	): Promise<string | null> {
		if (stepsSinceMessage(messages) >= MAX_STEPS_PER_MESSAGE) return LIMIT_TEXT.steps;
		const spent = await spentLimit(db, id, settings);
		if (!spent) return null;
		log.info({ conversationId: id, limit: spent }, "assistant limit reached");
		return LIMIT_TEXT[spent];
	}

	/** One model call, its text streamed to the sockets as it comes. */
	async function streamStep(
		id: string,
		client: ModelClient,
		request: StepRequest,
	): Promise<StepOutcome> {
		const out: StepOutcome = {
			messageId: randomUUID(),
			text: "",
			calls: [],
			usage: null,
			started: false,
			failure: null,
		};
		try {
			for await (const part of client.step(request)) {
				out.started = true;
				if (part.type === "text") {
					out.text += part.text;
					await emit(id, {
						type: "text.delta",
						messageId: out.messageId,
						text: part.text,
					});
				} else if (part.type === "tool-call") {
					out.calls.push({ id: part.id, name: part.name, input: part.input });
				} else {
					out.usage = part.usage;
				}
			}
		} catch (error) {
			out.failure =
				error instanceof ModelError
					? error
					: new ModelError(request.signal.aborted ? "aborted" : "other");
		}
		return out;
	}

	/** Count, store and report one finished step; true when it failed and the turn is over. */
	async function settleStep(
		caller: TurnCaller,
		step: StepOutcome,
		request: StepRequest,
		model: string,
	): Promise<boolean> {
		const id = caller.conversationId;
		// A stopped or figure-less step is charged its maximum (SPEC.md section 20.5, "The cap").
		const usage = chargeFor({ ...step, error: step.failure }, request);
		if (usage) {
			await chargeStep(db, { conversationId: id, userId: caller.userId, model, usage });
		}
		if (step.text !== "") {
			await emit(id, {
				type: "message",
				id: step.messageId,
				role: "assistant",
				markdown: step.text,
			});
		}
		if (!step.failure) return false;
		if (step.failure.code === "aborted") {
			await finish(id, "interrupted");
			return true;
		}
		log.warn(
			{ conversationId: id, code: step.failure.code },
			"assistant model step failed",
		);
		await emit(id, { type: "error", message: step.failure.message });
		await finish(id, "error");
		return true;
	}

	/** Show a step's calls, then answer, run or ask about each; how the turn goes on. */
	async function runCalls(
		caller: TurnCaller,
		calls: ToolCall[],
		signal: AbortSignal,
	): Promise<"done" | "interrupted" | "continue"> {
		const id = caller.conversationId;
		for (const call of calls) {
			await emit(id, {
				type: "tool.started",
				id: call.id,
				name: call.name,
				title: callTitle(call, caller.tools),
				input: asJson(call.input),
			});
		}
		// Every read runs before any card is drawn, so an answer to a card
		// cannot arrive while the turn is still busy with a read.
		const resolved = calls.map((call) => ({
			call,
			resolved: resolveCall(call, caller.tools),
		}));
		const reads = resolved.filter((one) => !waitsForPerson(one.resolved));
		const cards = resolved.filter((one) => waitsForPerson(one.resolved));
		for (const one of [...reads, ...cards]) {
			if (signal.aborted) break;
			await handleCall(caller, one.call, one.resolved);
		}
		if (signal.aborted) return "interrupted";
		return cards.length > 0 || calls.length === 0 ? "done" : "continue";
	}

	/** Model steps until a reply with no calls, a card, a limit, a stop or a failure. */
	async function runSteps(
		caller: TurnCaller,
		opened: OpenModel,
		signal: AbortSignal,
	): Promise<void> {
		const id = caller.conversationId;
		const { client, settings } = opened;
		const { tools } = assistantTools(caller.tools);
		const system = systemPrompt(caller.tools, await accountEmailEnabled(db));
		for (;;) {
			if (!(await caller.allowed())) {
				log.info({ conversationId: id }, "assistant session ended mid-turn");
				await finish(id, "interrupted");
				hub.closeAll(id, CloseCode.SESSION_ENDED, "session ended");
				return;
			}
			const messages = rebuildMessages((await loadEvents(db, id)).map((e) => e.event));
			const stop = await stopBeforeStep(id, messages, settings);
			if (stop !== null) {
				await say(id, stop);
				await finish(id, "done");
				return;
			}
			const request: StepRequest = {
				system,
				messages,
				tools,
				maxOutputTokens: MAX_OUTPUT_TOKENS,
				signal,
			};
			const step = await streamStep(id, client, request);
			if (await settleStep(caller, step, request, settings.model)) return;
			const next = await runCalls(caller, step.calls, signal);
			if (next !== "continue") {
				await finish(id, next);
				return;
			}
		}
	}

	/** Run `work` as the conversation's one turn; refuse when one is running. */
	async function asTurn(
		caller: TurnCaller,
		work: (signal: AbortSignal) => Promise<void>,
	): Promise<void> {
		const id = caller.conversationId;
		const turn = hub.beginTurn(id);
		if (!turn) {
			await refuse(caller, BUSY_TEXT);
			return;
		}
		try {
			await work(turn.signal);
		} catch (error) {
			log.error(
				{ conversationId: id, error: error instanceof Error ? error.name : "unknown" },
				"assistant turn failed",
			);
			await emit(id, { type: "error", message: FAILED_TEXT }).catch(() => {});
			if (hub.isRunning(id)) await finish(id, "error").catch(() => {});
		} finally {
			hub.endTurn(id);
		}
	}

	/** Open the model, or tell the sender why the assistant cannot answer; null then. */
	async function openOrRefuse(caller: TurnCaller): Promise<OpenModel | null> {
		const opened = await deps.openModel();
		if ("unavailable" in opened) {
			await refuse(caller, unavailableMessage(opened.unavailable));
			return null;
		}
		return opened;
	}

	return {
		/** A person's message: store it and run the model on it. */
		send(caller: TurnCaller, text: string): Promise<void> {
			// Refused before anything is stored or reaches the provider (SPEC.md section 24).
			if (looksLikeSecret(text)) return refuse(caller, SECRET_TEXT);
			return asTurn(caller, async (signal) => {
				const id = caller.conversationId;
				if ((await countPending(db, id)) > 0) {
					await refuse(caller, ANSWER_FIRST_TEXT);
					return;
				}
				const opened = await openOrRefuse(caller);
				if (!opened) return;
				await emit(id, { type: "turn.started", at: Date.now() });
				await emit(id, {
					type: "message",
					id: randomUUID(),
					role: "user",
					markdown: text,
				});
				await nameConversation(db, id, text);
				await touchConversation(db, id);
				await runSteps(caller, opened, signal);
			});
		},

		/** A model turn on the conversation as it stands, as after Diagnose's reads. */
		reply(caller: TurnCaller): Promise<void> {
			return asTurn(caller, async (signal) => {
				const opened = await openOrRefuse(caller);
				if (!opened) return;
				await emit(caller.conversationId, { type: "turn.started", at: Date.now() });
				await runSteps(caller, opened, signal);
			});
		},

		/**
		 * A person's answer to a card. The claim is atomic, so a second tab or
		 * a replay runs nothing. An overdue answer expires the card; an
		 * approval from a session other than the one that saw the card is
		 * refused and the card stays. An approved call is checked again and
		 * runs as this socket's session, so a sign-out or a lost role since
		 * the card was drawn is enforced.
		 */
		answer(
			caller: TurnCaller,
			answer: { id: string; optionId: string; confirmation?: string | undefined },
		): Promise<void> {
			return asTurn(caller, async (signal) => {
				const id = caller.conversationId;
				const row = await pendingApproval(db, id, answer.id);
				if (!row) return;
				const status = decide(answer, row.confirm_text);
				// An overdue card expires first, before any step-up prompt (SPEC.md section 20.5, "Cards").
				if (
					(await expireApprovals(db, hub, {
						conversationId: id,
						toolCallId: answer.id,
					})) > 0
				)
					return;
				const sessionId = hashSessionToken(caller.run.sessionToken);
				const seenHere = row.session_id === sessionId;
				if (status === "approved" && seenHere && (await stepUpLapsed(caller, row))) {
					await hub.tell(id, caller.socket, {
						type: "error",
						message: STEP_UP_TEXT,
						code: "STEP_UP_REQUIRED",
					});
					return;
				}
				const claimed = await claimApproval(
					db,
					id,
					answer.id,
					status === "approved" ? { status, sessionId } : { status },
				);
				if (!claimed) {
					const expired = await expireApprovals(db, hub, {
						conversationId: id,
						toolCallId: answer.id,
					});
					// A card the seeing session already decided needs no word about it.
					if (
						expired === 0 &&
						status === "approved" &&
						!seenHere &&
						(await pendingApproval(db, id, answer.id))
					) {
						await refuse(caller, OTHER_SESSION_TEXT);
					}
					return;
				}
				await touchConversation(db, id);
				await emit(id, { type: "turn.started", at: Date.now() });
				await emit(id, {
					type: "card.resolved",
					id: answer.id,
					decision: cardDecision(status),
				});
				if (status === "approved") await runApproved(caller, claimed);
				else await output(id, answer.id, REFUSED_TEXT, true);
				if ((await countPending(db, id)) > 0) {
					await finish(id, "done");
					return;
				}
				const opened = await openOrRefuse(caller);
				if (!opened) {
					await finish(id, "error");
					return;
				}
				await runSteps(caller, opened, signal);
			});
		},

		interrupt(caller: TurnCaller): void {
			hub.interrupt(caller.conversationId);
		},
	};
}
