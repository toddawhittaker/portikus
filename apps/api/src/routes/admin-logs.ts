import { requireRole } from "@portikus/auth";
import { LogCountsQuery, type LogPage, LogQuery } from "@portikus/contracts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerDeps } from "../deps.js";
import { sendNoStoreError } from "../http.js";
import { LogCounter } from "../logs/counts.js";
import { readLogPage } from "../logs/filter.js";
import {
	JournalReader,
	LogsBusyError,
	LogsCancelledError,
	LogsUnavailableError,
} from "../logs/journal.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Aborted when the browser goes away (a reload or a filter change), so its
 * journal read stops and frees one of the two slots at once (ADR 0036).
 */
function cancelOnDisconnect(reply: FastifyReply): AbortSignal {
	const gone = new AbortController();
	reply.raw.once("close", () => {
		if (!reply.raw.writableEnded) gone.abort();
	});
	// A browser that left during the sign-in check will not close again.
	if (reply.raw.destroyed) gone.abort();
	return gone.signal;
}

/** Map the reader's failures to their answers; anything else is a real error. */
function sendReadFailure(request: FastifyRequest, reply: FastifyReply, error: unknown) {
	// Nobody is left to read the answer; 499 marks it in the request log.
	if (error instanceof LogsCancelledError) return reply.code(499).send();
	if (error instanceof LogsBusyError) {
		return sendNoStoreError(
			reply,
			429,
			"RATE_LIMITED",
			"Log search is busy. Try again in a moment.",
		);
	}
	if (error instanceof LogsUnavailableError) {
		request.log.warn(
			{ code: "LOGS_UNAVAILABLE", error: error.message },
			"logs unavailable",
		);
		return sendNoStoreError(
			reply,
			503,
			"LOGS_UNAVAILABLE",
			"The platform's logs cannot be read right now. On the VM, journalctl still shows them.",
		);
	}
	throw error;
}

/**
 * `GET /admin/logs` and `GET /admin/logs/counts` (docs/adr/0036): the
 * platform's own JSON lines from the journal, redacted, for administrators.
 * Reading logs is not audited.
 */
export function registerAdminLogRoutes(
	app: FastifyInstance,
	{ db, config }: ServerDeps,
): void {
	const reader = new JournalReader({ path: config.JOURNALCTL_PATH });
	const counter = new LogCounter(reader);

	app.get(
		"/admin/logs",
		{ preHandler: requireRole("administrator") },
		async (request, reply) => {
			const signal = cancelOnDisconnect(reply);
			const parsed = LogQuery.safeParse(request.query);
			if (!parsed.success) {
				return sendNoStoreError(reply, 400, "VALIDATION_FAILED", "invalid log query");
			}
			const query = parsed.data;

			let instanceName: string | null = null;
			let workspaceAddress: string | null = null;
			if (query.workspace) {
				const row = await db
					.selectFrom("workspaces")
					.select(["incus_instance_name", "agent_address"])
					.where("id", "=", query.workspace)
					.executeTakeFirst();
				instanceName = row?.incus_instance_name ?? null;
				workspaceAddress = row?.agent_address ?? null;
			}

			let found: Awaited<ReturnType<typeof readLogPage>>;
			try {
				found = await readLogPage(
					reader,
					query,
					instanceName,
					workspaceAddress,
					signal,
				);
			} catch (error) {
				return sendReadFailure(request, reply, error);
			}

			// The kernel's outbound-limit lines name a workspace by address only. The
			// address is the one recorded now, so an old line may name a later holder.
			const addresses = [
				...new Set(
					found.lines
						.map(({ line }) => line.workspaceAddress)
						.filter((a): a is string => typeof a === "string"),
				),
			];
			if (addresses.length > 0) {
				const rows = await db
					.selectFrom("workspaces")
					.select(["id", "owner_user_id", "agent_address"])
					.where("agent_address", "in", addresses)
					.execute();
				const byAddress = new Map(rows.map((row) => [row.agent_address, row]));
				for (const { line } of found.lines) {
					const row = byAddress.get(line.workspaceAddress as string);
					if (!row) continue;
					line.workspaceId = row.id;
					line.userId = row.owner_user_id;
				}
			}

			// One query per page for the display names of the users on it.
			const userIds = [
				...new Set(
					found.lines
						.map(({ line }) => line.userId)
						.filter((id): id is string => typeof id === "string" && UUID.test(id)),
				),
			];
			const names = new Map<string, string>();
			if (userIds.length > 0) {
				const rows = await db
					.selectFrom("users")
					.select(["id", "display_name"])
					.where("id", "in", userIds)
					.execute();
				for (const row of rows) names.set(row.id, row.display_name);
			}

			const body: LogPage = {
				lines: found.lines.map(({ cursor, at, service, line }) => ({
					cursor,
					at: at.toISOString(),
					service,
					line,
					userName:
						typeof line.userId === "string" ? (names.get(line.userId) ?? null) : null,
				})),
				nextCursor: found.nextCursor,
				scanComplete: found.scanComplete,
				skippedLines: found.skippedLines,
			};
			return reply.header("cache-control", "no-store").send(body);
		},
	);

	app.get(
		"/admin/logs/counts",
		{ preHandler: requireRole("administrator") },
		async (request, reply) => {
			const parsed = LogCountsQuery.safeParse(request.query);
			if (!parsed.success) {
				return sendNoStoreError(
					reply,
					400,
					"VALIDATION_FAILED",
					"invalid log counts query",
				);
			}
			try {
				const body = await counter.counts(parsed.data.range, cancelOnDisconnect(reply));
				return reply.header("cache-control", "no-store").send(body);
			} catch (error) {
				return sendReadFailure(request, reply, error);
			}
		},
	);
}
