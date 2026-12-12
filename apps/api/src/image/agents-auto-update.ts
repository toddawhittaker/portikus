import { join } from "node:path";
import {
	CodingAgentsFile,
	IMAGE_JOB_STALE_MS,
	IMAGE_JOB_SYSTEM_REQUESTER,
	type ImageJobView,
	isJobActive,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import type { Kysely } from "kysely";
import { readJson, submitRootJob } from "../job-files.js";
import {
	allImageJobs,
	imageJobLock,
	imageJobRequest,
	newerCodingAgentsOf,
} from "./image-jobs.js";
import { readPublished } from "./release-notices.js";

/**
 * The nightly run starts in this hour of UTC: 08:00 UTC is 03:00 US Eastern
 * standard time, when few students work. The site has no timezone setting.
 */
export const AUTO_UPDATE_HOUR = 8;
/** Short enough that one tick always lands inside the hour. */
const TICK_MS = 15 * 60_000;

export type AutoUpdateDecision =
	| "off"
	| "not-tonight"
	| "tried-tonight"
	| "up-to-date"
	| "busy"
	| "start";

/** Midnight UTC before `now`: the start of tonight's single attempt. */
function startOfNight(now: Date): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Whether to start `agents-update` now (SPEC.md section 22.6). One attempt
 * per night, so a failing update cannot loop; a failure the night before
 * does not stop tonight's attempt.
 */
export function decideAgentsAutoUpdate(input: {
	enabled: boolean;
	now: Date;
	lastAttemptAt: Date | null;
	newer: { claude: string | null; codex: string | null };
	jobs: readonly ImageJobView[];
}): AutoUpdateDecision {
	if (!input.enabled) return "off";
	if (input.now.getUTCHours() !== AUTO_UPDATE_HOUR) return "not-tonight";
	if (input.lastAttemptAt && input.lastAttemptAt >= startOfNight(input.now)) {
		return "tried-tonight";
	}
	if (!input.newer.claude && !input.newer.codex) return "up-to-date";
	const now = input.now.getTime();
	if (input.jobs.some((job) => isJobActive(job, IMAGE_JOB_STALE_MS, now)))
		return "busy";
	return "start";
}

/**
 * When the system last asked for an agents update, from the audit log. The
 * row comes before the request file, so a request whose file could not be
 * written (a failed row for the same job) is not an attempt (SPEC.md 24.11).
 */
async function lastAttemptAt(db: Kysely<Database>): Promise<Date | null> {
	const row = await db
		.selectFrom("audit_events as asked")
		.select("asked.at")
		.where("asked.action", "=", "image.job_requested")
		.where("asked.actor", "=", IMAGE_JOB_SYSTEM_REQUESTER)
		.where("asked.result", "=", "ok")
		.where(({ not, exists, selectFrom }) =>
			not(
				exists(
					selectFrom("audit_events as failed")
						.select("failed.id")
						.whereRef("failed.target", "=", "asked.target")
						.where("failed.action", "=", "image.job_requested")
						.where("failed.result", "=", "failed"),
				),
			),
		)
		.orderBy("asked.at", "desc")
		.limit(1)
		.executeTakeFirst();
	return row ? new Date(row.at) : null;
}

/** Decide, and queue the job when the decision is to start; returns the decision. */
export async function runAgentsAutoUpdate(
	db: Kysely<Database>,
	jobsDir: string,
	imagesDir: string,
	log: Pick<Logger, "error">,
	now: Date = new Date(),
): Promise<AutoUpdateDecision> {
	const settings = await db
		.selectFrom("settings")
		.select("coding_agents_auto_update")
		.where("id", "=", 1)
		.executeTakeFirst();
	const enabled = settings?.coding_agents_auto_update ?? false;
	if (!enabled) return "off";
	if (now.getUTCHours() !== AUTO_UPDATE_HOUR) return "not-tonight";
	return submitRootJob<
		AutoUpdateDecision,
		ReturnType<typeof imageJobRequest>,
		ImageJobView
	>({
		db,
		dir: jobsDir,
		lock: imageJobLock,
		locked: () => "busy",
		queue: {
			jobs: () => allImageJobs(jobsDir),
			staleMs: IMAGE_JOB_STALE_MS,
			busy: async (jobs) => {
				const decision = decideAgentsAutoUpdate({
					enabled,
					now,
					lastAttemptAt: await lastAttemptAt(db),
					newer: newerCodingAgentsOf(
						await readPublished(imagesDir),
						await readJson(join(imagesDir, "coding-agents.json"), CodingAgentsFile),
					),
					jobs,
				});
				return decision === "start" ? null : { stop: decision };
			},
		},
		prepare: async () =>
			imageJobRequest({ kind: "agents-update" }, IMAGE_JOB_SYSTEM_REQUESTER, log),
		done: () => "start",
	});
}

/** Check now and every quarter hour; errors are logged, never thrown. */
export function startAgentsAutoUpdate(options: {
	db: Kysely<Database>;
	logger: Logger;
	jobsDir: string;
	imagesDir: string;
}): () => void {
	const { db, logger, jobsDir, imagesDir } = options;
	const tick = async (): Promise<void> => {
		try {
			const decision = await runAgentsAutoUpdate(db, jobsDir, imagesDir, logger);
			if (decision === "start") logger.info("nightly coding agents update requested");
		} catch (e) {
			logger.error({ error: errorMessage(e) }, "coding agents auto-update error");
		}
	};
	const timer = setInterval(() => void tick(), TICK_MS);
	timer.unref();
	void tick();
	return () => clearInterval(timer);
}
