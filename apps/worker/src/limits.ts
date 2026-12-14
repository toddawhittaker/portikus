import {
	HealthSample,
	type InstanceLimits,
	instanceLimits,
	SITE_LIMIT_COLUMNS,
	sameInstanceLimits,
	WorkspaceLimits,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import type { Kysely } from "kysely";
import { type ControllerClient, controllerErrorCode } from "./controller-client.js";
import { startLoop } from "./loop.js";
import { createThrottleReader } from "./network-guard.js";
import { createRetryGate } from "./retry-gate.js";

/** How often the worker looks for limits an administrator changed. */
const LIMITS_SYNC_SECONDS = 10;

/** How long a failed limits write rests before the worker tries it again. */
export const LIMITS_RETRY_SECONDS = 300;

interface ProfileCaps {
	up: string | null;
	down: string | null;
}

function sameCaps(a: ProfileCaps, b: ProfileCaps | null): boolean {
	return b !== null && a.up === b.up && a.down === b.down;
}

export interface LimitsSyncOptions {
	db: Kysely<Database>;
	controller: ControllerClient;
	logger: Logger;
	now?: () => Date;
}

/**
 * Build the tick that sets each workspace's CPU, memory, process and network
 * limits on its instance (SPEC.md sections 19.4, 20.1, ADR 0089). It is the
 * only writer of those keys. What an instance must have is each override in
 * `limits_config`, else the site's value from `settings`, with a network
 * guard throttle lowering the direction it slowed; the tick compares that
 * with `limits_applied` and asks the controller for any difference. Incus
 * applies the keys live to a running container, so any state is applied
 * except `provisioning`, where the instance may not exist yet. An `error` row
 * is included: a start the isolation check refused over a stale capped eth0
 * ends there, and only this write can fix it (SPEC.md 24.4). If its instance
 * is gone, the write fails and is audited and rested like any other failure.
 *
 * When the profile eth0's caps differ from the ones stored in `settings` (an
 * upgrade moves them, and the first tick after the upgrade has none stored),
 * every instance's limits are sent once more, unaudited, so an eth0 copy that
 * now equals the profile's is dropped rather than pinned at the old value. The
 * caps are stored, not kept in memory: a restart is not a change, and sending
 * again then would rewrite an eth0 that drifted by hand into the platform's
 * form just before the start's isolation check (SPEC.md section 24.4).
 *
 * A failure is audited once for each wanted set and retried after
 * LIMITS_RETRY_SECONDS, so a broken controller is not hammered.
 */
export function createLimitsSync(options: LimitsSyncOptions): () => Promise<void> {
	const { db, controller, logger } = options;
	const now = options.now ?? (() => new Date());
	const gate = createRetryGate<string>({ now, restSeconds: LIMITS_RETRY_SECONDS });
	const readThrottle = createThrottleReader(logger);
	// The workspaces to send again since the profile's caps changed.
	const refresh = new Set<string>();

	return async function tick(): Promise<void> {
		try {
			const site = await db
				.selectFrom("settings")
				.select([...SITE_LIMIT_COLUMNS, "profile_network_caps"])
				.where("id", "=", 1)
				.executeTakeFirst();
			// The worker seeds the settings row before its loop; until then nothing is known.
			if (!site) return;
			const profile = await loadProfileCaps();
			const rows = await db
				.selectFrom("workspaces")
				.select([
					"id",
					"incus_instance_name",
					"limits_config",
					"limits_applied",
					"network_throttle",
				])
				.where("incus_instance_name", "is not", null)
				.where("state", "!=", "provisioning")
				.execute();
			// A workspace whose cap equals the profile's has an eth0 of its own until
			// the controller is asked again, so a profile change is a difference.
			if (profile !== null && !sameCaps(profile, site.profile_network_caps)) {
				for (const row of rows) refresh.add(row.id);
				await db
					.updateTable("settings")
					.set({ profile_network_caps: JSON.stringify(profile) })
					.where("id", "=", 1)
					.execute();
			}

			for (const row of rows) {
				const config = WorkspaceLimits.safeParse(row.limits_config ?? {});
				if (!config.success || !row.incus_instance_name) continue;
				// An unreadable throttle must not stop every other limit reaching the instance.
				const throttle = readThrottle(row.id, row.network_throttle);
				const wanted = instanceLimits(config.data, site, throttle);
				const same = sameInstanceLimits(row.limits_applied, wanted);
				if (same && !refresh.has(row.id)) continue;
				if (gate.isResting(row.id, JSON.stringify(wanted))) continue;
				if (same) await resend(row.id, row.incus_instance_name, wanted);
				else
					await applyOne(row.id, row.incus_instance_name, wanted, row.limits_applied);
			}
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "limits sync failed");
		}
	};

	/** The profile eth0's upload and download caps from the newest health sample, or null. */
	async function loadProfileCaps(): Promise<ProfileCaps | null> {
		const row = await db
			.selectFrom("health_samples")
			.select("sample")
			.orderBy("observed_at", "desc")
			.orderBy("id", "desc")
			.limit(1)
			.executeTakeFirst();
		const parsed = HealthSample.safeParse(row?.sample);
		const limits = parsed.success ? parsed.data.host?.profileLimits : null;
		if (!limits) return null;
		const up = limits.networkUp ?? limits.network ?? null;
		const down = limits.networkDown ?? limits.network ?? null;
		return { up, down };
	}

	/**
	 * Send unchanged limits again after the profile changed, so the controller
	 * drops an eth0 copy that now equals the profile's. Nothing changes in the
	 * database, so nothing is audited.
	 */
	async function resend(
		id: string,
		instance: string,
		wanted: InstanceLimits,
	): Promise<void> {
		try {
			await controller.setLimits(instance, wanted);
			refresh.delete(id);
			gate.clear(id);
		} catch (e) {
			gate.recordFailure(id, JSON.stringify(wanted));
			logger.warn(
				{ workspaceId: id, errorCode: controllerErrorCode(e) },
				"limits resend failed",
			);
		}
	}

	async function applyOne(
		id: string,
		instance: string,
		wanted: InstanceLimits,
		applied: WorkspaceLimits | null,
	): Promise<void> {
		const key = JSON.stringify(wanted);
		try {
			await controller.setLimits(instance, wanted);
		} catch (e) {
			const errorCode = controllerErrorCode(e);
			const first = gate.recordFailure(id, key);
			logger.warn({ workspaceId: id, errorCode }, "limits apply failed");
			if (first) {
				await recordAudit(db, {
					actor: "worker",
					target: id,
					action: "workspace.limits_apply_failed",
					result: "failed",
					metadata: {
						errorCode,
						to: wanted,
					},
				});
			}
			return;
		}
		gate.clear(id);
		refresh.delete(id);

		// Record what the instance now has even if the wanted limits changed
		// meanwhile: a revert to the old values then still differs and is applied.
		await db
			.updateTable("workspaces")
			.set({ limits_applied: key })
			.where("id", "=", id)
			.execute();

		logger.info({ workspaceId: id, ...wanted }, "limits applied");
		await recordAudit(db, {
			actor: "worker",
			target: id,
			action: "workspace.limits_applied",
			result: "ok",
			metadata: {
				from: applied ?? {},
				to: wanted,
			},
		});
	}
}

/** Run the limits sync now and then every LIMITS_SYNC_SECONDS; returns a stop function. */
export function startLimitsSync(options: LimitsSyncOptions): () => void {
	const tick = createLimitsSync(options);
	return startLoop("limits sync", options.logger, tick, LIMITS_SYNC_SECONDS * 1000);
}
