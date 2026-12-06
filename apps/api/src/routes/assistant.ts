import type { WebSocket } from "@fastify/websocket";
import { isStaff, loadSession, sessionGate } from "@portikus/auth";
import {
	type ApiError,
	AssistantClientMessage,
	AssistantContext,
	type AssistantStatus,
	CloseCode,
	type ConversationList,
	CreateConversationRequest,
	MAX_CHAT_CLIENT_FRAME_BYTES,
} from "@portikus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { openModelClient, unavailableMessage } from "../ai/settings.js";
import { planDiagnose, startDiagnose } from "../assistant/diagnose.js";
import { createAssistantHub } from "../assistant/hub.js";
import { createAssistantLoop, type TurnCaller } from "../assistant/loop.js";
import { startAssistantRetention } from "../assistant/retention.js";
import {
	createConversation,
	deleteConversation,
	listConversations,
	ownConversation,
	toSummary,
} from "../assistant/store.js";
import { teachesCourse } from "../courses/membership.js";
import type { ServerDeps } from "../deps.js";
import { parseFieldsOr400, sendError, UuidParam } from "../http.js";
import { whenReplaced } from "../sessions/rotate.js";
import { createSocketSlots } from "../workspaces/socket-slots.js";

/** Open assistant sockets per person, across every tab and conversation. */
const MAX_SOCKETS_PER_USER = 10;

/** How often an open socket re-checks its caller, so a revocation lands within 2 seconds (SPEC.md section 24.7). */
const CALLER_CHECK_MS = 1000;

/**
 * Administrators and instructors in a signed-in browser only (SPEC.md
 * sections 20.4 and 24.1). The routes are on the catalog's not-exposed list,
 * so the key gate already refuses a key; this holds even if that changed.
 */
async function staffSession(request: FastifyRequest, reply: FastifyReply) {
	if (request.apiKey || !request.sessionToken) {
		const body: ApiError = {
			code: "NOT_AVAILABLE_TO_API_KEYS",
			message: "The assistant is used from a signed-in browser.",
		};
		return reply.status(403).send(body);
	}
	if (!isStaff(request.user?.role)) {
		return sendError(
			reply,
			403,
			"FORBIDDEN",
			"Only administrators and instructors use the assistant.",
		);
	}
}

const NOT_FOUND_MESSAGE = "Conversation not found";

/**
 * The built-in assistant (SPEC.md section 20.4): its status, a person's own
 * conversations, and one WebSocket per conversation that speaks the chat's
 * wire events. A conversation that is not the caller's answers 404.
 */
export function registerAssistantRoutes(app: FastifyInstance, deps: ServerDeps): void {
	const { db, config, logger } = deps;
	const hub = createAssistantHub(db);
	const loop = createAssistantLoop({
		app,
		db,
		hub,
		log: logger,
		openModel: () => openModelClient(db, config),
	});
	const sockets = createSocketSlots(MAX_SOCKETS_PER_USER);
	const staffOnly = { preHandler: staffSession };

	let stopRetention: (() => Promise<void>) | undefined;
	app.addHook("onReady", async () => {
		stopRetention = startAssistantRetention({ db, hub, logger });
	});
	app.addHook("onClose", async () => {
		hub.abortAll();
		await stopRetention?.();
	});

	app.get("/assistant/status", staffOnly, async () => {
		const opened = await openModelClient(db, config);
		const status: AssistantStatus =
			"unavailable" in opened
				? { enabled: false, reason: opened.unavailable }
				: { enabled: true, reason: null };
		return status;
	});

	app.post("/assistant/conversations", staffOnly, async (request, reply) => {
		const body = parseFieldsOr400(CreateConversationRequest, request.body ?? {}, reply);
		if (!body) return reply;
		const user = request.user;
		if (!user) return reply;
		if (body.context !== undefined) {
			// Diagnose reads site-wide operations an instructor may not run.
			if (user.role !== "administrator") {
				return sendError(
					reply,
					403,
					"FORBIDDEN",
					"Only administrators can diagnose an item or ask for setup help.",
				);
			}
			if (!planDiagnose(body.context)) {
				return sendError(
					reply,
					400,
					"VALIDATION_FAILED",
					"That item cannot be diagnosed.",
				);
			}
		}
		if (body.courseId !== undefined) {
			const known =
				user.role === "administrator"
					? await db
							.selectFrom("lti_contexts")
							.select("id")
							.where("id", "=", body.courseId)
							.executeTakeFirst()
					: (await teachesCourse(db, { userId: user.id, courseId: body.courseId })) ||
						undefined;
			if (!known) return sendError(reply, 404, "NOT_FOUND", "Course not found");
		}
		const opened = await openModelClient(db, config);
		if ("unavailable" in opened) {
			return reply.status(409).send({
				code: "AI_NOT_ENABLED",
				message: unavailableMessage(opened.unavailable),
				reason: opened.unavailable,
			});
		}
		const row = await createConversation(db, {
			userId: user.id,
			courseId: body.courseId ?? null,
			context: body.context ?? null,
			// A Diagnose conversation looks and reports; it never changes anything.
			readOnly: body.context !== undefined,
		});
		return reply.status(201).send(toSummary(row));
	});

	app.get("/assistant/conversations", staffOnly, async (request) => {
		const user = request.user;
		const rows = user ? await listConversations(db, user.id) : [];
		const list: ConversationList = { conversations: rows.map(toSummary) };
		return list;
	});

	app.delete("/assistant/conversations/:id", staffOnly, async (request, reply) => {
		const params = UuidParam.safeParse(request.params);
		const user = request.user;
		if (
			!params.success ||
			!user ||
			!(await deleteConversation(db, user.id, params.data.id))
		) {
			return sendError(reply, 404, "NOT_FOUND", NOT_FOUND_MESSAGE);
		}
		hub.closeAll(params.data.id, CloseCode.NOT_FOUND, "conversation deleted");
		return reply.status(204).send();
	});

	app.get(
		"/assistant/conversations/:id/socket",
		{
			websocket: true,
			// A HEAD twin would reach the socket handler and crash.
			exposeHeadRoute: false,
			preHandler: [
				staffSession,
				// Refused before the upgrade, like the other sockets.
				async (request, reply) => {
					const params = UuidParam.safeParse(request.params);
					const user = request.user;
					const own =
						params.success && user
							? await ownConversation(db, user.id, params.data.id)
							: undefined;
					if (!own) return sendError(reply, 404, "NOT_FOUND", NOT_FOUND_MESSAGE);
				},
			],
		},
		async (socket: WebSocket, request: FastifyRequest) => {
			// The browser may send as soon as the socket opens, and ws drops a
			// frame no listener hears, so a frame waits here for the lookups below.
			let ready!: (handle: (text: string) => void) => void;
			const handler = new Promise<(text: string) => void>((resolve) => {
				ready = resolve;
			});
			socket.on("message", (data, isBinary) => {
				if (isBinary) {
					socket.close(1003, "text frames only");
					return;
				}
				const text = data.toString();
				if (Buffer.byteLength(text) > MAX_CHAT_CLIENT_FRAME_BYTES) {
					socket.close(1009, "frame too large");
					return;
				}
				void handler.then((handle) => handle(text));
			});
			const params = UuidParam.parse(request.params);
			const user = request.user;
			const sessionToken = request.sessionToken;
			const conversation = user
				? await ownConversation(db, user.id, params.id)
				: undefined;
			if (!user || !sessionToken || !conversation) {
				socket.close(CloseCode.NOT_FOUND, "conversation not found");
				return;
			}
			// The client may have left during the lookup, and no close event comes after it.
			if (socket.readyState !== socket.OPEN) return;
			if (!sockets.take(user.id)) {
				socket.close(CloseCode.TOO_MANY_SOCKETS, "too many connections");
				return;
			}
			const id = conversation.id;
			const context = AssistantContext.safeParse(conversation.context);
			const token: string = sessionToken;
			const userAgent = request.headers["user-agent"];

			/**
			 * The caller for this frame, or null when the session no longer may
			 * use the assistant. The token is looked up as it is: a socket never
			 * follows a new session ID, so an old token cannot act in a window
			 * a later proof opened (SPEC.md section 5.3).
			 */
			async function callerNow(): Promise<TurnCaller | null> {
				const now = await loadSession(db, token);
				if (!now || now.id !== conversation?.user_id || !isStaff(now.role)) return null;
				if (sessionGate(now)) return null;
				return {
					conversationId: id,
					userId: now.id,
					tools: {
						role: now.role,
						readOnly: conversation.read_only,
						setup: context.data?.kind === "setup",
						courseId: conversation.course_id,
					},
					run: {
						kind: "assistant",
						sessionToken: token,
						ip: request.ip,
						...(userAgent === undefined ? {} : { userAgent }),
					},
					socket,
					allowed: async () => (await callerNow()) !== null,
				};
			}

			async function handle(text: string): Promise<void> {
				let json: unknown;
				try {
					json = JSON.parse(text);
				} catch {
					return;
				}
				const message = AssistantClientMessage.safeParse(json);
				if (!message.success) return;
				const caller = await callerNow();
				if (!caller) {
					socket.close(CloseCode.SESSION_ENDED, "session ended");
					return;
				}
				const frame = message.data;
				if (frame.type === "send") await loop.send(caller, frame.text);
				else if (frame.type === "permission.answer") await loop.answer(caller, frame);
				else loop.interrupt(caller);
			}

			ready((text) => {
				void handle(text).catch((error: unknown) => {
					request.log.error(
						{
							conversationId: id,
							error: error instanceof Error ? error.name : "unknown",
						},
						"assistant socket frame failed",
					);
				});
			});
			// The browser reconnects with the new cookie.
			const forget = whenReplaced(token, () =>
				socket.close(CloseCode.SESSION_REPLACED, "session ID changed"),
			);
			// A socket that sends nothing still stops with the caller's access.
			let checking = false;
			const recheck = setInterval(() => {
				if (socket.readyState !== socket.OPEN) {
					clearInterval(recheck);
					return;
				}
				if (checking) return;
				checking = true;
				void callerNow()
					.then((caller) => {
						if (!caller) socket.close(CloseCode.SESSION_ENDED, "session ended");
					})
					.catch((error: unknown) => {
						request.log.error(
							{
								conversationId: id,
								error: error instanceof Error ? error.name : "unknown",
							},
							"assistant socket re-check failed",
						);
					})
					.finally(() => {
						checking = false;
					});
			}, CALLER_CHECK_MS);
			socket.on("close", () => {
				clearInterval(recheck);
				forget();
				hub.detach(id, socket);
				sockets.release(user.id);
			});
			await hub.attach(id, socket);
			// Closed while the history was being sent: the close handler ran first.
			if (socket.readyState !== socket.OPEN) {
				hub.detach(id, socket);
				return;
			}
			// A Diagnose conversation reads its item first; a conversation already begun is left alone.
			const first = context.success ? await callerNow() : null;
			if (context.success && first) {
				// startDiagnose and the loop catch and log their own failures.
				void startDiagnose({ app, db, hub, reply: loop.reply }, first, context.data);
			}
		},
	);
}
