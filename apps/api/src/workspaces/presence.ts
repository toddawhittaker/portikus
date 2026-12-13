import { randomUUID } from "node:crypto";
import { requireUser } from "@portikus/auth";
import type { ApiConfig } from "@portikus/config";
import { PRESENCE_HEARTBEAT_MS } from "@portikus/contracts";
import type { Database } from "@portikus/db";
import type { preHandlerAsyncHookHandler } from "fastify";
import type { Kysely } from "kysely";
import { recordActivity } from "../activity.js";
import { sendWorkspaceNotFound, UuidParam } from "../http.js";
import {
	countActive,
	findOwnedWorkspace,
	findWorkspaceOwnedBy,
	type WorkspaceRow,
} from "./workspace-view.js";

/** How often an attached terminal or chat refreshes its presence row (SPEC.md §6.4). */
export const PRESENCE_INTERVAL_MS = PRESENCE_HEARTBEAT_MS;

/**
 * Browser presence for a workspace (SPEC.md §6.4). Both the workspace socket
 * and a terminal attachment register here, so a terminal alone keeps the
 * workspace running and cancels the shutdown timer.
 */
export async function openPresence(
	db: Kysely<Database>,
	workspaceId: string,
	connectionId: string,
): Promise<void> {
	const now = new Date().toISOString();

	await db
		.insertInto("workspace_connections")
		.values({ id: connectionId, workspace_id: workspaceId })
		.execute();

	await db
		.updateTable("workspaces")
		.set({
			desired_state: "running",
			last_active_connection_at: now,
			updated_at: now,
		})
		.where("id", "=", workspaceId)
		// An archived workspace stays stopped; a reconnect must not undo the archive.
		.where("archived_at", "is", null)
		.execute();
}

/** Remove one presence row when its socket goes away. */
export async function dropPresence(
	db: Kysely<Database>,
	connectionId: string,
): Promise<void> {
	await db.deleteFrom("workspace_connections").where("id", "=", connectionId).execute();
}

/** Keep a presence row fresh while its socket stays open. */
export async function touchPresence(
	db: Kysely<Database>,
	connectionId: string,
): Promise<void> {
	await db
		.updateTable("workspace_connections")
		.set({ last_seen_at: new Date().toISOString() })
		.where("id", "=", connectionId)
		.execute();
}

/**
 * Hold presence while `stream` is open: a zip download streaming with no page
 * open must not be cut off by the disconnect timer or the idle stop (SPEC.md
 * §6.4, §11.2). The row is refreshed like a socket's and dropped when the
 * stream ends or is aborted. Only the owner can start a download, so each
 * refresh also counts as their activity; presence alone never holds off the
 * idle stop, or a forgotten tab would.
 */
export async function holdPresenceWhile(
	db: Kysely<Database>,
	workspaceId: string,
	stream: NodeJS.EventEmitter,
): Promise<void> {
	const connectionId = randomUUID();
	let ended = false;
	let opened = false;
	let timer: NodeJS.Timeout | undefined;
	const release = () => {
		if (ended) return;
		ended = true;
		clearInterval(timer);
		if (opened) void dropPresence(db, connectionId).catch(() => {});
	};
	// Listened for before the insert, so an end during it is not missed.
	stream.once("close", release);
	stream.once("error", release);
	await openPresence(db, workspaceId, connectionId);
	opened = true;
	await recordActivity(db, workspaceId);
	if (ended) {
		await dropPresence(db, connectionId);
		return;
	}
	timer = setInterval(() => {
		void touchPresence(db, connectionId).catch(() => {});
		void recordActivity(db, workspaceId).catch(() => {});
	}, PRESENCE_INTERVAL_MS);
	timer.unref();
}

/** Concurrent sockets allowed per workspace (SPEC.md §24.2). */
const MAX_CONNECTIONS_PER_WORKSPACE = 16;

declare module "fastify" {
	interface FastifyRequest {
		/** The workspace row the upgrade guard already loaded and authorized. */
		workspaceRow?: WorkspaceRow;
	}
}

/**
 * The shared preHandler for a workspace WebSocket upgrade: validate the id,
 * load the workspace the caller may see, and refuse a workspace that already
 * has too many sockets (SPEC.md §5.3, §24.2). The row it loaded is left on the
 * request so the handler never has to re-query without an ownership filter.
 *
 * Terminal sockets pass `ownerOnly`, because an administrator may look at a
 * workspace but must not attach to a student's terminal (SPEC.md §20.2).
 */
export function workspaceUpgradeGuard(
	db: Kysely<Database>,
	config: ApiConfig,
	options: { ownerOnly: boolean; adminSockets?: Map<string, number> },
): preHandlerAsyncHookHandler {
	return async (request, reply) => {
		const user = requireUser(request);
		const params = UuidParam.safeParse(request.params);
		if (!params.success) {
			return reply
				.status(400)
				.send({ code: "VALIDATION_FAILED", message: params.error.message });
		}
		const row = options.ownerOnly
			? await findWorkspaceOwnedBy(db, params.data.id, user.id)
			: await findOwnedWorkspace(db, user, params.data.id);
		if (!row) {
			return sendWorkspaceNotFound(reply);
		}
		// An administrator's socket is not presence, so it is capped by its own count.
		const active =
			options.adminSockets && row.owner_user_id !== user.id
				? (options.adminSockets.get(params.data.id) ?? 0)
				: await countActive(db, params.data.id, config);
		if (active >= MAX_CONNECTIONS_PER_WORKSPACE) {
			return reply.status(429).send({
				code: "TOO_MANY_CONNECTIONS",
				message: "This workspace already has too many open connections",
			});
		}
		request.workspaceRow = row;
	};
}

/**
 * Work a socket starts outlives the request that caused it, so shutdown has to
 * drain it: a query that outlives the pool leaves its connection checked out,
 * and closing the pool then waits for that connection forever.
 */
export function createPendingWork(): {
	track: (work: Promise<unknown>) => void;
	drain: () => Promise<void>;
} {
	const pending = new Set<Promise<unknown>>();
	return {
		track(work) {
			pending.add(work);
			// The caller handles a rejection; the derived promise must not report it again.
			work.finally(() => pending.delete(work)).catch(() => {});
		},
		async drain() {
			// A handler already running can start more work, so keep draining.
			while (pending.size > 0) {
				await Promise.allSettled([...pending]);
			}
		},
	};
}
