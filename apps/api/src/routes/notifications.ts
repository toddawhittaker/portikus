import { requireUser } from "@portikus/auth";
import {
	ListNotificationsQuery,
	NoNotificationFields,
	type Notification,
	type NotificationList,
	type NotificationTone,
	RecordNotificationRequest,
	UpdateNotificationRequest,
} from "@portikus/contracts";
import {
	type Database,
	type NotificationsTable,
	recordNotification,
} from "@portikus/db";
import type { FastifyInstance } from "fastify";
import type { Kysely, Selectable } from "kysely";
import type { ServerDeps } from "../deps.js";
import { parseOr400, sendError, UuidParam } from "../http.js";
import { check, createCounter } from "../rate-limit.js";

/** How many notifications one user may record per minute before 429. */
export const NOTIFICATION_RECORDS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

function toNotification(row: Selectable<NotificationsTable>): Notification {
	return {
		id: row.id,
		tone: row.tone as NotificationTone,
		title: row.title,
		body: row.body,
		createdAt: row.created_at.toISOString(),
		readAt: row.read_at ? row.read_at.toISOString() : null,
		...(row.triage !== null ? { triage: row.triage } : {}),
	};
}

async function unreadCount(db: Kysely<Database>, userId: string): Promise<number> {
	const row = await db
		.selectFrom("notifications")
		.select((eb) => eb.fn.countAll<string>().as("n"))
		.where("user_id", "=", userId)
		.where("read_at", "is", null)
		.executeTakeFirstOrThrow();
	return Number(row.n);
}

/**
 * The signed-in user's notification history (SPEC.md section 8.5, ADR 0033).
 * Every query is scoped to the caller, so no one can read or change another
 * user's notifications. Titles and bodies are never logged (ADR 0012).
 */
export function registerNotificationRoutes(
	app: FastifyInstance,
	{ db }: ServerDeps,
): void {
	const records = createCounter(NOTIFICATION_RECORDS_PER_MINUTE, WINDOW_MS);

	function overRecordLimit(userId: string): boolean {
		return !check(records, userId).allowed;
	}

	app.get("/me/notifications", async (request, reply) => {
		const user = requireUser(request);
		const query = parseOr400(
			ListNotificationsQuery,
			request.query ?? {},
			reply,
			"Invalid page request",
		);
		if (!query) return reply;
		const rows = await db
			.selectFrom("notifications")
			.selectAll()
			.where("user_id", "=", user.id)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(query.limit)
			.execute();
		const out: NotificationList = {
			notifications: rows.map(toNotification),
			unreadCount: await unreadCount(db, user.id),
		};
		return out;
	});

	app.post("/me/notifications", async (request, reply) => {
		const user = requireUser(request);
		const body = RecordNotificationRequest.safeParse(request.body ?? {});
		if (!body.success) {
			// The message names no field value, so the text never echoes back.
			return sendError(reply, 400, "VALIDATION_FAILED", "Invalid notification");
		}
		if (overRecordLimit(user.id)) {
			request.log.warn("notification record rate limit reached");
			return sendError(reply, 429, "RATE_LIMITED", "Too many notifications just now.");
		}
		const row = await recordNotification(db, user.id, body.data);
		return reply.status(201).send(toNotification(row));
	});

	app.patch("/me/notifications/:id", async (request, reply) => {
		const user = requireUser(request);
		const params = UuidParam.safeParse(request.params);
		const body = UpdateNotificationRequest.safeParse(request.body ?? {});
		if (!params.success || !body.success) {
			return sendError(reply, 400, "VALIDATION_FAILED", "Invalid request");
		}
		// Marking an already-read notification keeps its first read time.
		await db
			.updateTable("notifications")
			.set({ read_at: new Date().toISOString() })
			.where("id", "=", params.data.id)
			.where("user_id", "=", user.id)
			.where("read_at", "is", null)
			.execute();
		const row = await db
			.selectFrom("notifications")
			.selectAll()
			.where("id", "=", params.data.id)
			.where("user_id", "=", user.id)
			.executeTakeFirst();
		if (!row) return sendError(reply, 404, "NOT_FOUND", "Notification not found");
		return toNotification(row);
	});

	app.post("/me/notifications/read-all", async (request, reply) => {
		const user = requireUser(request);
		if (!NoNotificationFields.safeParse(request.body ?? {}).success) {
			return sendError(reply, 400, "VALIDATION_FAILED", "Invalid request");
		}
		await db
			.updateTable("notifications")
			.set({ read_at: new Date().toISOString() })
			.where("user_id", "=", user.id)
			.where("read_at", "is", null)
			.execute();
		return reply.status(204).send();
	});

	app.delete("/me/notifications", async (request, reply) => {
		const user = requireUser(request);
		if (!NoNotificationFields.safeParse(request.body ?? {}).success) {
			return sendError(reply, 400, "VALIDATION_FAILED", "Invalid request");
		}
		// A kept notice, such as a credential reset, stays (SPEC.md section 24.13).
		await db
			.deleteFrom("notifications")
			.where("user_id", "=", user.id)
			.where("kept", "=", false)
			.execute();
		return reply.status(204).send();
	});
}
