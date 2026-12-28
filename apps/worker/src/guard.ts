import {
	allowanceFor,
	type EffectiveGuard,
	effectiveGuard,
	GUARD_PLATFORM_COLUMNS,
	GUARD_SAMPLE_SECONDS,
	type InstanceUsage,
	idleLift,
	instanceLimits,
	isThrottling,
	latestRun,
	newRunBetween,
	SAMPLE_RETENTION_MINUTES,
	SITE_LIMIT_COLUMNS,
	THROTTLE_LIFTED_TITLE,
	type ThrottleHoldPlatform,
	throttleHold,
	WorkspaceLimits,
} from "@portikus/contracts";
import {
	type Database,
	notifyAdministrators,
	recordAudit,
	recordNotification,
} from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import { type Kysely, sql } from "kysely";
import { type ControllerClient, controllerErrorCode } from "./controller-client.js";
import { startLoop } from "./loop.js";
import {
	createThrottleReader,
	judgeNetwork,
	NETWORK_GUARD_COLUMNS,
} from "./network-guard.js";
import { createRetryGate } from "./retry-gate.js";
import { usageSampleOf } from "./usage-sum.js";

/** How long one usage listing may take before the tick gives up. */
const USAGE_BUDGET_MS = 20_000;

export interface GuardOptions {
	db: Kysely<Database>;
	controller: ControllerClient;
	logger: Logger;
	now?: () => Date;
}

type Throttle = NonNullable<Database["workspaces"]["cpu_throttle"]["__select__"]>;

/** The mean of each sample's memory use as a percentage of its limit. */
function averageMemoryPercent(
	samples: { memory_bytes: string; memory_limit_bytes: string }[],
): number {
	let sum = 0;
	for (const s of samples) sum += Number(s.memory_bytes) / Number(s.memory_limit_bytes);
	return (sum / samples.length) * 100;
}

/** Round to one decimal place for the stored average. */
function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

/**
 * Build the resource guard tick (ADR 0032). Each tick reads every running
 * instance's CPU time and memory from the controller, stores one sample per
 * running workspace, throttles a workspace whose CPU average over the window
 * is above its threshold, lifts a throttle once the workspace has been
 * quiet, flags one whose memory average is, runs the network guard, and makes each
 * instance's CPU allowance match the database. A failed allowance write is
 * audited once and retried on the next tick.
 */
export function createGuard(options: GuardOptions): () => Promise<void> {
	const { db, controller, logger } = options;
	const now = options.now ?? (() => new Date());
	// No rest: a failed allowance write is tried again on the next tick, and audited once.
	const gate = createRetryGate<string | null>({ now });
	const readThrottle = createThrottleReader(logger);

	return async function tick(): Promise<void> {
		try {
			let usage: InstanceUsage[];
			try {
				usage = await controller.usage(USAGE_BUDGET_MS);
			} catch (e) {
				const errorCode = controllerErrorCode(e);
				logger.warn({ errorCode }, "guard usage read failed");
				return;
			}
			const at = now();
			const byName = new Map(usage.map((u) => [u.name, u]));

			const settings = await loadSettings();
			const rows = await loadRunning();
			for (const row of rows) {
				const inst = row.incus_instance_name
					? byName.get(row.incus_instance_name)
					: undefined;
				if (!inst) continue;
				try {
					await checkWorkspace(row, inst, settings, at);
				} catch (e) {
					logger.warn(
						{
							workspaceId: row.id,
							error: errorMessage(e),
						},
						"guard workspace check failed",
					);
				}
			}

			const cutoff = new Date(at.getTime() - SAMPLE_RETENTION_MINUTES * 60_000);
			await db
				.deleteFrom("workspace_usage_samples")
				.where("observed_at", "<", cutoff)
				.execute();
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "guard tick failed");
		}
	};

	function loadSettings() {
		return db
			.selectFrom("settings")
			.select([
				...GUARD_PLATFORM_COLUMNS,
				"cpu_idle_lift_minutes",
				"cpu_idle_lift_percent",
				"cpu_throttle_hold_after",
				"cpu_throttle_hold_hours",
				...NETWORK_GUARD_COLUMNS,
				...SITE_LIMIT_COLUMNS,
			])
			.where("id", "=", 1)
			.executeTakeFirst();
	}

	function loadRunning() {
		return db
			.selectFrom("workspaces")
			.select([
				"id",
				"incus_instance_name",
				"guard_config",
				"cpu_throttle",
				"memory_flag",
				"network_throttle",
				"limits_config",
			])
			.where("state", "=", "running")
			.where("incus_instance_name", "is not", null)
			.execute();
	}

	/** Sample one running workspace, judge it, and make its allowance match. */
	async function checkWorkspace(
		row: Awaited<ReturnType<typeof loadRunning>>[number],
		inst: InstanceUsage,
		settings: Awaited<ReturnType<typeof loadSettings>>,
		at: Date,
	): Promise<void> {
		let throttle = row.cpu_throttle;
		await recordSample(row.id, inst, at);
		if (settings) {
			const effective = effectiveGuard(settings, row.guard_config);
			const lift = idleLift(settings);
			if (throttle && lift && (await judgeLift(row.id, inst, throttle, lift, at)))
				throttle = null;
			else if (!throttle)
				throttle = await judgeCpu(row.id, inst, effective, settings, at);
			// The memory and network judgements are logged and isolated, so a
			// failure in one never stops the allowance below from reaching the instance.
			if (!row.memory_flag) {
				try {
					await judgeMemory(row.id, effective, at);
				} catch (e) {
					logger.warn(
						{ workspaceId: row.id, error: errorMessage(e) },
						"guard memory check failed",
					);
				}
			}
			try {
				const networkThrottle = readThrottle(row.id, row.network_throttle);
				// The caps in force price the time before a reboot no counter kept.
				const config = WorkspaceLimits.safeParse(row.limits_config ?? {});
				const limits = instanceLimits(
					config.success ? config.data : null,
					settings,
					networkThrottle,
				);
				await judgeNetwork(
					db,
					logger,
					{
						id: row.id,
						network_throttle: networkThrottle,
						caps: { upMbit: limits.networkUpMbit, downMbit: limits.networkDownMbit },
					},
					settings,
					at,
				);
			} catch (e) {
				logger.warn(
					{ workspaceId: row.id, error: errorMessage(e) },
					"guard network check failed",
				);
			}
		}
		// From the share, not the stored slice: the CPU limit may have changed since.
		const wanted = throttle && allowanceFor(throttle.sharePercent, inst.cpuLimit);
		await syncAllowance(row.id, inst, wanted);
	}

	async function recordSample(
		id: string,
		inst: InstanceUsage,
		at: Date,
	): Promise<void> {
		await db
			.insertInto("workspace_usage_samples")
			.values({
				workspace_id: id,
				observed_at: at.toISOString(),
				cpu_usage_ns: inst.cpuUsageNs,
				boot_marker: inst.bootMarker,
				cpu_limit: inst.cpuLimit,
				memory_bytes: inst.memoryBytes,
				memory_limit_bytes: inst.memoryLimitBytes,
				rx_bytes: inst.rxBytes,
				tx_bytes: inst.txBytes,
			})
			.execute();
	}

	/**
	 * The CPU average, in percent of the full limit, from the newest sample at
	 * or before `windowStart` (and after `since`, when given) up to `at`, or
	 * null with no such sample. See judgeCpu for how restarts count.
	 */
	async function averageCpu(
		id: string,
		inst: InstanceUsage,
		since: Date | null,
		windowStart: Date,
		at: Date,
	): Promise<number | null> {
		let anchorQuery = db
			.selectFrom("workspace_usage_samples")
			.select("observed_at")
			.where("workspace_id", "=", id)
			.where("observed_at", "<=", windowStart);
		if (since) anchorQuery = anchorQuery.where("observed_at", ">", since);
		const anchor = await anchorQuery
			.orderBy("observed_at", "desc")
			.limit(1)
			.executeTakeFirst();
		if (!anchor) return null;
		const samples = await db
			.selectFrom("workspace_usage_samples")
			.select([
				"observed_at",
				"cpu_usage_ns",
				"boot_marker",
				"cpu_limit",
				"rx_bytes",
				"tx_bytes",
			])
			.where("workspace_id", "=", id)
			.where("observed_at", ">=", anchor.observed_at)
			.where("observed_at", "<=", at)
			.orderBy("observed_at", "asc")
			.orderBy("id", "asc")
			.execute();
		let usedNs = 0n;
		for (let i = 1; i < samples.length; i++) {
			const prev = samples[i - 1];
			const cur = samples[i];
			if (!prev || !cur) continue;
			const after = BigInt(cur.cpu_usage_ns);
			if (newRunBetween(usageSampleOf(prev), usageSampleOf(cur))) {
				const gapMs = cur.observed_at.getTime() - prev.observed_at.getTime();
				const tailMs = Math.min(Math.max(gapMs, 0), GUARD_SAMPLE_SECONDS * 1000);
				usedNs += after + BigInt(tailMs) * 1_000_000n * BigInt(cur.cpu_limit);
			} else {
				usedNs += after - BigInt(prev.cpu_usage_ns);
			}
		}
		const elapsedNs = (at.getTime() - anchor.observed_at.getTime()) * 1e6;
		if (elapsedNs <= 0) return null;
		return (Number(usedNs) / (elapsedNs * inst.cpuLimit)) * 100;
	}

	/**
	 * Lift a throttle once the workspace has been quiet: the CPU
	 * average over the last `lift.minutes`, counting only samples taken
	 * after the throttle and measured against the full limit, is strictly
	 * below `lift.percent` and half the throttle share. Clears the row, drops the samples from before
	 * the throttle and audits, together. Returns whether it lifted.
	 */
	async function judgeLift(
		id: string,
		inst: InstanceUsage,
		throttle: Throttle,
		lift: { minutes: number; percent: number },
		at: Date,
	): Promise<boolean> {
		const throttledAt = new Date(throttle.at);
		const windowStart = new Date(at.getTime() - lift.minutes * 60_000);
		const average = await averageCpu(id, inst, throttledAt, windowStart, at);
		// A throttled workspace cannot use more than its share, so a busy one
		// at or under the quiet percent would lift and re-throttle forever.
		const quiet = Math.min(lift.percent, throttle.sharePercent / 2);
		if (average === null || !(average < quiet)) return false;
		const averagePercent = round1(average);
		const lifted = await db.transaction().execute(async (trx) => {
			const updated = await trx
				.updateTable("workspaces")
				.set({ cpu_throttle: null })
				.where("id", "=", id)
				.where(sql<string>`cpu_throttle->>'at'`, "=", throttle.at)
				.returning("owner_user_id")
				.executeTakeFirst();
			if (!updated) return false;
			await trx
				.deleteFrom("workspace_usage_samples")
				.where("workspace_id", "=", id)
				.where("observed_at", "<=", throttledAt)
				.execute();
			await recordAudit(trx, {
				actor: "worker",
				target: id,
				action: "workspace.cpu_throttle_lifted",
				result: "ok",
				metadata: { reason: "idle", averagePercent },
			});
			// Written whether or not a page is open, so a student who was away
			// still learns of the lift (SPEC.md 19.4).
			await recordNotification(trx, updated.owner_user_id, {
				tone: "success",
				title: THROTTLE_LIFTED_TITLE,
				body: "It was quiet long enough, so its processor limit was lifted.",
			});
			return true;
		});
		if (lifted) logger.info({ workspaceId: id, averagePercent }, "cpu throttle lifted");
		return lifted;
	}

	/**
	 * Throttle when CPU use over the last window of wall-clock time averages
	 * above the threshold; returns the new row. Usage is remembered across
	 * restarts: the CPU time between consecutive
	 * samples is summed and stopped time counts as no use. Across a restart
	 * (see newRunBetween) the later counter counts in full, plus the time
	 * before the restart, up to one sample interval, as full use: a reboot
	 * from inside the workspace must not hide what ran before it (security
	 * review, SPEC.md 19.4). The first judgement waits until the
	 * oldest kept sample is at least a window old, stopped time included.
	 */
	async function judgeCpu(
		id: string,
		inst: InstanceUsage,
		effective: EffectiveGuard,
		hold: ThrottleHoldPlatform,
		at: Date,
	): Promise<Throttle | null> {
		const windowStart = new Date(at.getTime() - effective.windowMinutes * 60_000);
		const average = await averageCpu(id, inst, null, windowStart, at);
		if (average === null) return null;
		if (!(average > effective.cpuThresholdPercent)) return null;

		let throttle: Throttle = {
			at: at.toISOString(),
			averagePercent: round1(average),
			thresholdPercent: effective.cpuThresholdPercent,
			windowMinutes: effective.windowMinutes,
			sharePercent: effective.throttleSharePercent,
			allowance: allowanceFor(effective.throttleSharePercent, inst.cpuLimit),
		};
		const written = await db.transaction().execute(async (trx) => {
			const current = await trx
				.selectFrom("workspaces")
				.select("cpu_throttle_recent")
				.where("id", "=", id)
				.forUpdate()
				.executeTakeFirst();
			const { recent, held } = throttleHold(
				hold,
				current?.cpu_throttle_recent ?? [],
				at,
			);
			if (held) throttle = { ...throttle, held };
			const updated = await trx
				.updateTable("workspaces")
				.set({
					cpu_throttle: JSON.stringify(throttle),
					cpu_throttle_recent: recent.map((t) => t.toISOString()),
				})
				.where("id", "=", id)
				.where("state", "=", "running")
				.where("cpu_throttle", "is", null)
				.executeTakeFirst();
			if (Number(updated.numUpdatedRows) === 0) return false;
			await recordAudit(trx, {
				actor: "worker",
				target: id,
				action: "workspace.cpu_throttled",
				result: "ok",
				metadata: {
					averagePercent: throttle.averagePercent,
					thresholdPercent: throttle.thresholdPercent,
					windowMinutes: throttle.windowMinutes,
					sharePercent: throttle.sharePercent,
					allowance: throttle.allowance,
				},
			});
			if (held) await recordHold(trx, id, held);
			return true;
		});
		if (!written) return null;
		logger.info(
			{ workspaceId: id, averagePercent: throttle.averagePercent },
			"cpu throttled",
		);
		return throttle;
	}

	/**
	 * Audit a held throttle and tell every administrator once (SPEC.md
	 * §19.4). The notice names no person: its text goes to the model when
	 * alerts are explained (SPEC.md section 20.4), and the Health tab names
	 * the owner.
	 */
	async function recordHold(
		trx: Kysely<Database>,
		id: string,
		held: { count: number; hours: number },
	): Promise<void> {
		await recordAudit(trx, {
			actor: "worker",
			target: id,
			action: "workspace.cpu_throttle_held",
			result: "ok",
			metadata: held,
		});
		await notifyAdministrators(trx, {
			tone: "warning",
			title: "A student's workspace stays slowed after a restart",
			body: `It was slowed ${held.count} times in the last ${held.hours} hours. The Health tab shows whose it is, and its detail panel can lift the throttle.`,
		});
	}

	/**
	 * Flag when memory averages above the threshold over the window, judged
	 * per run: only samples since the latest restart count, and at least
	 * half a window of them is needed (SPEC.md 19.4). A restart is what
	 * latestRun says: a new boot, a counter going down, or a gap where a
	 * stop left no samples.
	 */
	async function judgeMemory(
		id: string,
		effective: EffectiveGuard,
		at: Date,
	): Promise<void> {
		const windowStart = new Date(at.getTime() - effective.windowMinutes * 60_000);
		const all = await db
			.selectFrom("workspace_usage_samples")
			.select([
				"observed_at",
				"cpu_usage_ns",
				"boot_marker",
				"cpu_limit",
				"rx_bytes",
				"tx_bytes",
				"memory_bytes",
				"memory_limit_bytes",
			])
			.where("workspace_id", "=", id)
			.where("observed_at", ">", windowStart)
			.where("observed_at", "<=", at)
			.orderBy("observed_at", "asc")
			.orderBy("id", "asc")
			.execute();
		const samples = latestRun(all.map((row) => ({ ...usageSampleOf(row), ...row })));
		if (samples.length === 0 || samples.length < effective.windowMinutes / 2) return;
		const average = averageMemoryPercent(samples);
		if (!(average > effective.memoryThresholdPercent)) return;

		const flag = {
			at: at.toISOString(),
			averagePercent: round1(average),
			thresholdPercent: effective.memoryThresholdPercent,
			windowMinutes: effective.windowMinutes,
		};
		const written = await db.transaction().execute(async (trx) => {
			const updated = await trx
				.updateTable("workspaces")
				.set({ memory_flag: JSON.stringify(flag) })
				.where("id", "=", id)
				.where("state", "=", "running")
				.where("memory_flag", "is", null)
				.executeTakeFirst();
			if (Number(updated.numUpdatedRows) === 0) return false;
			await recordAudit(trx, {
				actor: "worker",
				target: id,
				action: "workspace.memory_flagged",
				result: "ok",
				metadata: {
					averagePercent: flag.averagePercent,
					thresholdPercent: flag.thresholdPercent,
					windowMinutes: flag.windowMinutes,
				},
			});
			return true;
		});
		if (written) {
			logger.info(
				{ workspaceId: id, averagePercent: flag.averagePercent },
				"memory flagged",
			);
		}
	}

	/** Make Incus hold the allowance the database says, or none (ADR 0032). */
	async function syncAllowance(
		id: string,
		inst: InstanceUsage,
		wanted: string | null,
	): Promise<void> {
		// A share that gives the whole CPU limit is no throttle, and Incus reports none.
		const allowance =
			wanted !== null && isThrottling(wanted, inst.cpuLimit) ? wanted : null;
		if (inst.cpuAllowance === allowance) {
			gate.clear(id);
			return;
		}
		try {
			await controller.setCpuAllowance(inst.name, allowance);
			gate.clear(id);
		} catch (e) {
			const errorCode = controllerErrorCode(e);
			logger.warn({ workspaceId: id, errorCode }, "cpu allowance write failed");
			if (gate.recordFailure(id, allowance)) {
				await recordAudit(db, {
					actor: "worker",
					target: id,
					action: "workspace.cpu_throttle_failed",
					result: "failed",
					metadata: { errorCode, allowance },
				});
			}
		}
	}
}

/** Run the guard now and then every GUARD_SAMPLE_SECONDS; returns a stop function. */
export function startGuard(options: GuardOptions): () => void {
	const tick = createGuard(options);
	return startLoop("resource guard", options.logger, tick, GUARD_SAMPLE_SECONDS * 1000);
}
