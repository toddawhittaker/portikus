import { requireRole, requireUser } from "@portikus/auth";
import {
	AcceptNoticeRequest,
	AI_NOTICE_VERSION,
	type AiSettingsView,
	aiHost,
	type ModelListResponse,
	ProxyHostsUpdate,
	type TestAiResult,
	UpdateAiSettingsRequest,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Kysely } from "kysely";
import { openAgentKey } from "../agent-keys/store.js";
import { addUsage, type CollectedStep, collectStep } from "../ai/collect.js";
import type { AiTool, StepRequest } from "../ai/model.js";
import {
	type AiSettings,
	loadAiSettings,
	modelClientFor,
	planSettingsUpdate,
	readProxyHosts,
	unlistedHosts,
} from "../ai/settings.js";
import { recordUsage, type StepUsage, usedThisMonth } from "../ai/usage.js";
import { admitPaidCall, chargeFor } from "../assistant/budget.js";
import type { ServerDeps } from "../deps.js";
import { parseFieldsOr400, sendError } from "../http.js";
import { submitSiteJob } from "../site/submit.js";

const adminOnly = { preHandler: requireRole("administrator") };

// What the settings page's "test" button asks the model. No Portikus data goes in it.
const AI_TEST_TOOL_NAME = "portikus_ping";
const AI_TEST_PROMPT = `Run the ${AI_TEST_TOOL_NAME} check now.`;
const TEST_SYSTEM =
	`You are checking a connection. Call the tool ${AI_TEST_TOOL_NAME} exactly once with ` +
	'{ "word": "pong" }. When it answers, reply with the word it returned and nothing else.';
const TEST_TOOL: AiTool = {
	name: AI_TEST_TOOL_NAME,
	description: "Returns the word it is given.",
	inputSchema: {
		type: "object",
		properties: { word: { type: "string" } },
		required: ["word"],
		additionalProperties: false,
	},
};
const TEST_STEP_MS = 60_000;
const TEST_MAX_OUTPUT_TOKENS = 300;

/**
 * The built-in AI settings page's routes (SPEC.md sections 20.4 and 24.8):
 * administrator only, and never reachable with an API key because they carry
 * the provider's key. The key is write-only.
 */
export function registerAdminAiRoutes(
	app: FastifyInstance,
	{ db, config }: ServerDeps,
): void {
	const jobsDir = config.SITE_JOBS_DIR;

	async function view(settings: AiSettings): Promise<AiSettingsView> {
		const { listed } = await readProxyHosts(config, app.log);
		return {
			enabled: settings.enabled,
			providerKind: settings.providerKind ?? "openai-compatible",
			baseUrl: settings.baseUrl,
			model: settings.model,
			keySet: settings.keySealed !== null,
			keyHint: settings.keyHint,
			monthlyTokenCap: settings.monthlyTokenCap,
			conversationTokenBudget: settings.conversationTokenBudget,
			noticeVersion: settings.noticeVersion,
			noticeAcceptedAt: settings.noticeAcceptedAt?.toISOString() ?? null,
			noticeAcceptedBy: settings.noticeAcceptedBy,
			usedThisMonth: await usedThisMonth(db),
			priceSources: settings.priceSources,
			triageEnabled: settings.triageEnabled,
			triageDailyLimit: settings.triageDailyLimit,
			triageForward: settings.triageForward,
			hostListed: settings.baseUrl !== null && listed.has(aiHost(settings.baseUrl)),
		};
	}

	app.get("/admin/ai", adminOnly, async (_request, reply) => {
		return reply
			.header("cache-control", "no-store")
			.send(await view(await loadAiSettings(db)));
	});

	/**
	 * Adds the hosts of the saved addresses to the server proxy host list
	 * through the same request the proxy hosts page makes. False means the
	 * reply has been sent: a full list, or a site job already running.
	 */
	async function offerProxyHosts(
		reply: FastifyReply,
		adminId: string,
		addresses: string[],
	): Promise<boolean> {
		if (!jobsDir) return true;
		const { page, listed } = await readProxyHosts(config, app.log);
		const missing = unlistedHosts(addresses, listed);
		if (missing.length === 0) return true;
		const next = ProxyHostsUpdate.safeParse({
			hosts: [...new Set([...page, ...missing].map((h) => h.toLowerCase()))],
		});
		if (!next.success) {
			sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"The server proxy host list cannot take these hosts. Remove one on the Egress page first.",
			);
			return false;
		}
		const job = await submitSiteJob(reply, db, jobsDir, `user:${adminId}`, {
			kind: "proxy-hosts",
			hosts: next.data.hosts,
		});
		return job !== null;
	}

	// One read of every student's stored key, each opened for its own provider.
	async function heldByStudent(trx: Kysely<Database>, key: string): Promise<boolean> {
		const rows = await trx
			.selectFrom("agent_provider_keys")
			.select(["user_id", "provider", "key_sealed"])
			.execute();
		return rows.some(
			(row) => openAgentKey(config, row.user_id, row.provider, row.key_sealed) === key,
		);
	}

	app.put("/admin/ai", adminOnly, async (request, reply) => {
		const admin = requireUser(request);
		const body = parseFieldsOr400(UpdateAiSettingsRequest, request.body ?? {}, reply);
		if (!body) return reply;
		// The row is locked from the read to the write, so a save that runs at the
		// same time plans against this one's result: a key never ends up paired
		// with a provider or address another save wrote (SPEC.md section 20.5).
		const sent = await db.transaction().execute(async (trx) => {
			await trx
				.selectFrom("ai_settings")
				.select("id")
				.where("id", "=", 1)
				.forUpdate()
				.execute();
			const current = await loadAiSettings(trx);
			const plan = planSettingsUpdate(body, current, config);
			if ("status" in plan) {
				sendError(reply, plan.status, plan.code, plan.message);
				return true;
			}

			// No key may reach a student and the built-in AI (SPEC.md sections 10.6
			// and 24.8); uploads take this same row lock before they look.
			if (body.key !== undefined && (await heldByStudent(trx, body.key))) {
				sendError(
					reply,
					400,
					"VALIDATION_FAILED",
					"A student already holds this key; the built-in AI needs a key of its own.",
				);
				return true;
			}

			if (body.addProxyHost === true) {
				const baseUrl = body.baseUrl ?? current.baseUrl;
				const addresses = [
					...(baseUrl ? [baseUrl] : []),
					...(body.priceSources ?? current.priceSources),
				];
				if (!(await offerProxyHosts(reply, admin.id, addresses))) return true;
			}

			if (plan.changed.length > 0) {
				await trx
					.updateTable("ai_settings")
					.set({
						...plan.patch,
						updated_at: new Date().toISOString(),
						updated_by: admin.id,
					})
					.where("id", "=", 1)
					.execute();
				await recordAudit(trx, {
					actor: `user:${admin.id}`,
					target: "ai_settings",
					action: "ai_settings.updated",
					result: "ok",
					metadata: {
						changed: plan.changed,
						...(plan.keyChange ? { key: plan.keyChange } : {}),
					},
				});
			}
			return false;
		});
		if (sent) return reply;
		return reply
			.header("cache-control", "no-store")
			.send(await view(await loadAiSettings(db)));
	});

	app.post("/admin/ai/notice", adminOnly, async (request, reply) => {
		const admin = requireUser(request);
		const body = parseFieldsOr400(AcceptNoticeRequest, request.body ?? {}, reply);
		if (!body) return reply;
		if (body.noticeVersion !== AI_NOTICE_VERSION) {
			return sendError(
				reply,
				400,
				"VALIDATION_FAILED",
				"That notice is out of date. Reload the page and read the current one.",
			);
		}
		await db.transaction().execute(async (trx) => {
			const now = new Date().toISOString();
			await trx
				.updateTable("ai_settings")
				.set({
					notice_version: body.noticeVersion,
					notice_accepted_by: admin.id,
					notice_accepted_at: now,
					updated_at: now,
					updated_by: admin.id,
				})
				.where("id", "=", 1)
				.execute();
			await recordAudit(trx, {
				actor: `user:${admin.id}`,
				target: "ai_settings",
				action: "ai.notice_accepted",
				result: "ok",
				metadata: { noticeVersion: body.noticeVersion },
			});
		});
		return reply
			.header("cache-control", "no-store")
			.send(await view(await loadAiSettings(db)));
	});

	// A real tool-call round trip with the saved settings, to show a small model
	// that cannot call tools before anyone relies on it (SPEC.md section 20.4).
	app.post("/admin/ai/test", adminOnly, async (request, reply) => {
		const admin = requireUser(request);
		const found = modelClientFor(await loadAiSettings(db), config);
		const opened = "unavailable" in found ? null : found;
		const total: StepUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		let counted = false;
		const done = (stage: TestAiResult["stage"], errorCode: string | null) => {
			const result: TestAiResult = {
				ok: errorCode === null,
				stage,
				errorCode,
				model: opened?.settings.model ?? null,
				usage: counted
					? { inputTokens: total.input, outputTokens: total.output }
					: null,
			};
			return reply.header("cache-control", "no-store").send(result);
		};
		if (!opened) return done(null, "not-configured");

		const { client, settings } = opened;
		// Admitted just before each call, even with the feature off, and charged as
		// soon as it ends: the reported usage, nothing if it never reached the
		// provider, or else the maximum (SPEC.md section 20.5, "The cap"). The result shows only what the provider reported.
		const paidStep = async (req: StepRequest): Promise<CollectedStep | null> => {
			if (!(await admitPaidCall(db, settings))) return null;
			const answer = await collectStep(client, req);
			const usage = chargeFor(answer, req);
			if (usage) {
				await recordUsage(db, {
					userId: admin.id,
					purpose: "assistant",
					model: settings.model,
					usage,
				});
			}
			if (answer.usage) {
				counted = true;
				addUsage(total, answer.usage);
			}
			return answer;
		};
		const stepRequest = (messages: StepRequest["messages"]): StepRequest => ({
			system: TEST_SYSTEM,
			messages,
			tools: [TEST_TOOL],
			maxOutputTokens: TEST_MAX_OUTPUT_TOKENS,
			signal: AbortSignal.timeout(TEST_STEP_MS),
		});
		const prompt = { role: "user" as const, text: AI_TEST_PROMPT };

		const first = await paidStep(stepRequest([prompt]));
		if (!first) return done(null, "monthly-cap");
		if (first.error) return done(first.started ? "connect" : null, first.error.code);
		if (!first.usage) return done("connect", "bad-response");
		const call = first.calls[0];
		if (!call) return done("reply", "no-tool-call");
		const word = (call.input as { word?: unknown } | null)?.word;
		if (call.name !== AI_TEST_TOOL_NAME || typeof word !== "string") {
			return done("reply", "bad-tool-call");
		}

		const second = await paidStep(
			stepRequest([
				prompt,
				{ role: "assistant", text: first.text, toolCalls: [call] },
				{ role: "tool", results: [{ id: call.id, name: call.name, text: "pong" }] },
			]),
		);
		if (!second) return done("tool-call", "monthly-cap");
		if (second.error) return done("tool-call", second.error.code);
		if (!second.text.trim()) return done("tool-call", "empty-reply");
		return done("tool-result", null);
	});

	app.get("/admin/ai/models", adminOnly, async (_request, reply) => {
		const opened = modelClientFor(await loadAiSettings(db), config);
		const out: ModelListResponse = {
			models: "unavailable" in opened ? null : await opened.client.listModels(),
		};
		return reply.header("cache-control", "no-store").send(out);
	});
}
