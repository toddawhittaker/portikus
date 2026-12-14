import { HEALTH_SAMPLE_SECONDS } from "@portikus/config";
import {
	type HealthSample,
	POOL_FULL_PERCENT,
	POOL_WARN_PERCENT,
	poolFillPercent,
} from "@portikus/contracts";
import { type Database, notifyAdministrators } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import { type Kysely, sql } from "kysely";
import { type ControllerClient, controllerErrorCode } from "./controller-client.js";
import { startLoop } from "./loop.js";

/** How long one host snapshot may take before the sample records a failure. */
const HOST_SNAPSHOT_BUDGET_MS = 20_000;

/** How long samples are kept. */
const HEALTH_RETENTION_DAYS = 7;

/** A level re-arms only once the fill falls this many points below it. */
const POOL_REARM_POINTS = 5;

/** Consecutive failed samples (about this many minutes) before administrators hear the controller is down. */
export const CONTROLLER_DOWN_SAMPLES = 3;

/** 0 below every threshold, else the highest threshold the pool is held at. */
export type PoolLevel = 0 | typeof POOL_WARN_PERCENT | typeof POOL_FULL_PERCENT;

/**
 * The pool's alert level after a sample: the highest threshold the fill has
 * reached, kept until the fill falls POOL_REARM_POINTS below it, so a fill
 * wobbling around a threshold alerts once (ADR 0034).
 */
export function nextPoolLevel(previous: PoolLevel, fill: number): PoolLevel {
	for (const threshold of [POOL_FULL_PERCENT, POOL_WARN_PERCENT] as const) {
		if (fill >= threshold) return threshold;
		if (previous >= threshold && fill >= threshold - POOL_REARM_POINTS)
			return threshold;
	}
	return 0;
}

export interface HealthSamplerOptions {
	db: Kysely<Database>;
	controller: ControllerClient;
	logger: Logger;
	now?: () => Date;
}

/**
 * Build the tick that writes one `health_samples` row (SPEC.md §25.6). A row
 * is written even when the controller cannot be reached, so the age of the
 * newest row doubles as the worker's heartbeat. Old rows are pruned in the
 * same tick.
 */
export function createHealthSampler(
	options: HealthSamplerOptions,
): () => Promise<void> {
	const { db, controller, logger } = options;
	const now = options.now ?? (() => new Date());
	// Kept in memory only: a worker restart may repeat one alert, which is accepted.
	let poolLevel: PoolLevel = 0;
	let unreachableSamples = 0;

	return async function tick(): Promise<void> {
		try {
			// The database, not the controller, is the source of truth for state.
			const running = await db
				.selectFrom("workspaces")
				.select((eb) => eb.fn.countAll<string>().as("n"))
				.where("state", "=", "running")
				.executeTakeFirstOrThrow();
			const sample = await takeSample(controller, logger, Number(running.n));
			await storeSample(db, sample, now());

			unreachableSamples = sample.controller.reachable ? 0 : unreachableSamples + 1;
			// Raised once per outage: only on the sample that reaches the count.
			if (unreachableSamples === CONTROLLER_DOWN_SAMPLES) {
				await notifyAdministrators(db, {
					tone: "danger",
					title: "The workspace controller is not responding",
					body: "Workspaces cannot start or stop. The Health tab on the admin page shows when it stopped answering.",
				});
				logger.info("controller outage alert sent");
			}

			if (sample.host) {
				const fill = poolFillPercent(sample.host.pool);
				const level = nextPoolLevel(poolLevel, fill);
				if (level > poolLevel) {
					await notifyPoolLevel(db, level, Math.floor(fill));
					logger.info(
						{ fillPercent: Math.floor(fill), level },
						"storage pool alert sent",
					);
				}
				poolLevel = level;
			}
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "health sample failed");
		}
	};
}

/** Ask the controller for the host's state; an unreachable controller is part of the sample. */
async function takeSample(
	controller: ControllerClient,
	logger: Logger,
	runningWorkspaces: number,
): Promise<HealthSample> {
	try {
		return {
			controller: { reachable: true, errorCode: null },
			host: await controller.hostSnapshot(HOST_SNAPSHOT_BUDGET_MS),
			runningWorkspaces,
		};
	} catch (e) {
		const errorCode = controllerErrorCode(e);
		logger.debug({ errorCode }, "host snapshot failed");
		return {
			controller: { reachable: false, errorCode },
			host: null,
			runningWorkspaces,
		};
	}
}

/** Store a sample, trim the older ones' instance lists and prune past retention. */
async function storeSample(
	db: Kysely<Database>,
	sample: HealthSample,
	at: Date,
): Promise<void> {
	const inserted = await db
		.insertInto("health_samples")
		.values({ observed_at: at.toISOString(), sample: JSON.stringify(sample) })
		.returning("id")
		.executeTakeFirstOrThrow();
	// Only the newest sample keeps the per-instance list and volume use, so the
	// series stays small.
	await db
		.updateTable("health_samples")
		.set({
			sample: sql`jsonb_set(jsonb_set(sample, '{host,instances}', '[]'::jsonb), '{host,volumes}', 'null'::jsonb)`,
		})
		.where("id", "<>", inserted.id)
		.where(
			sql<boolean>`(jsonb_array_length(sample->'host'->'instances') > 0 OR jsonb_typeof(sample->'host'->'volumes') = 'object')`,
		)
		.execute();
	const cutoff = new Date(at.getTime() - HEALTH_RETENTION_DAYS * 86_400_000);
	await db.deleteFrom("health_samples").where("observed_at", "<", cutoff).execute();
}

/** Record a storage-pool notification for every enabled administrator (ADR 0033). */
async function notifyPoolLevel(
	db: Kysely<Database>,
	level: PoolLevel,
	fill: number,
): Promise<void> {
	const full = level === POOL_FULL_PERCENT;
	await notifyAdministrators(db, {
		tone: full ? "danger" : "warning",
		title: full
			? `Storage pool is ${fill}% full; new workspaces are refused`
			: `Storage pool is ${fill}% full`,
		body: "The Health tab on the admin page shows the details.",
	});
}

/** Run the sampler now and then every HEALTH_SAMPLE_SECONDS; returns a stop function. */
export function startHealthSampling(
	options: HealthSamplerOptions,
	tick: () => Promise<void> = createHealthSampler(options),
): () => void {
	return startLoop(
		"health sampling",
		options.logger,
		tick,
		HEALTH_SAMPLE_SECONDS * 1000,
	);
}
