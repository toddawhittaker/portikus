import type { Database } from "@portikus/db";
import type { FastifyReply } from "fastify";
import { type Kysely, sql } from "kysely";
import { sendError } from "../http.js";

/**
 * Most project rows one workspace may hold, active, archived and missing
 * together (SPEC.md §24.2). Real class use is a few dozen; the bound keeps a
 * student who churns directories from growing the database without limit.
 */
export const MAX_PROJECT_ROWS = 500;

export const PROJECT_LIMIT_MESSAGE = `This workspace has reached its limit of ${MAX_PROJECT_ROWS} projects, counting archived and missing ones. Delete projects you no longer need, then try again.`;

/** How long a discovered row's directory must be gone before retention may delete it. */
export const MISSING_RETENTION_DAYS = 30;

async function rowCount(db: Kysely<Database>, workspaceId: string): Promise<number> {
	const { count } = await db
		.selectFrom("projects")
		.select((eb) => eb.fn.countAll<string>().as("count"))
		.where("workspace_id", "=", workspaceId)
		.executeTakeFirstOrThrow();
	return Number(count);
}

/** Rows the workspace may still add, read without a lock for an early refusal. */
export async function projectRoom(
	db: Kysely<Database>,
	workspaceId: string,
): Promise<number> {
	return MAX_PROJECT_ROWS - (await rowCount(db, workspaceId));
}

/**
 * Rows the workspace may still add, inside a transaction that holds the
 * workspace's project lock until it commits, so two inserts cannot both see
 * the last free place. The lock does not block other references to the
 * workspace row (FOR NO KEY UPDATE).
 */
export async function lockedProjectRoom(
	trx: Kysely<Database>,
	workspaceId: string,
): Promise<number> {
	await trx
		.selectFrom("workspaces")
		.select("id")
		.where("id", "=", workspaceId)
		.forNoKeyUpdate()
		.execute();
	return MAX_PROJECT_ROWS - (await rowCount(trx, workspaceId));
}

export function sendProjectLimit(reply: FastifyReply): FastifyReply {
	return sendError(reply, 409, "PROJECT_LIMIT", PROJECT_LIMIT_MESSAGE);
}

/**
 * Record which rows' directories the agent's listing shows and which it does
 * not (SPEC.md §7.6). `complete` is false when the listing was cut short, and
 * then a row absent from it is not known to be missing.
 */
export async function markMissing(
	db: Kysely<Database>,
	workspaceId: string,
	present: string[],
	complete: boolean,
): Promise<void> {
	if (present.length > 0) {
		await db
			.updateTable("projects")
			.set({ missing_since: null })
			.where("workspace_id", "=", workspaceId)
			.where("missing_since", "is not", null)
			.where("slug", "in", present)
			.execute();
	}
	if (!complete) return;
	let missing = db
		.updateTable("projects")
		.set({ missing_since: sql<string>`now()` })
		.where("workspace_id", "=", workspaceId)
		.where("missing_since", "is", null);
	if (present.length > 0) missing = missing.where("slug", "not in", present);
	await missing.execute();
}

/** Tables whose rows for a project mean the student did something with it. */
const USER_DATA_TABLES = [
	"recovery_points",
	"project_shares",
	"check_runs",
	"live_help_sessions",
	"terminals",
] as const;

/** Most rows one listing deletes, so the work per request stays bounded. */
const RETENTION_BATCH = 100;

/**
 * Delete discovered rows whose directory has been gone for the retention
 * period and that hold nothing of the student's: no recovery points, shares,
 * check runs, live help sessions, saved layout or terminals (SPEC.md §7.6).
 * Every other row is kept for good.
 */
export async function pruneMissing(
	db: Kysely<Database>,
	workspaceId: string,
): Promise<number> {
	const result = await db
		.deleteFrom("projects")
		.where("id", "in", (eb) =>
			eb
				.selectFrom("projects as p")
				.select("p.id")
				.where("p.workspace_id", "=", workspaceId)
				.where("p.source", "=", "discovered")
				.where(
					"p.missing_since",
					"<",
					sql<Date>`now() - make_interval(days => ${MISSING_RETENTION_DAYS})`,
				)
				.where("p.layout", "is", null)
				.where(({ and, not, exists, selectFrom }) =>
					and(
						USER_DATA_TABLES.map((table) =>
							not(
								exists(
									selectFrom(table)
										.select(sql`1`.as("one"))
										.whereRef(`${table}.project_id`, "=", "p.id"),
								),
							),
						),
					),
				)
				.limit(RETENTION_BATCH),
		)
		.executeTakeFirst();
	return Number(result.numDeletedRows);
}
