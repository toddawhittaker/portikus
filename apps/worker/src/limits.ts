import {
	type InstanceLimits,
	instanceLimits,
	NetworkThrottle,
	SITE_LIMIT_COLUMNS,
	sameInstanceLimits,
	WorkspaceLimits,
} from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import type { Kysely } from "kysely";
import { type ControllerClient, controllerErrorCode } from "./controller-client.js";
import { startLoop } from "./loop.js";
import { createRetryGate } from "./retry-gate.js";

/** How often the worker looks for limits an administrator changed. */
const LIMITS_SYNC_SECONDS = 10;

/** How long a failed limits write rests before the worker tries it again. */
export const LIMITS_RETRY_SECONDS = 300;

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
 * A failure is audited once for each wanted set and retried after
 * LIMITS_RETRY_SECONDS, so a broken controller is not hammered.
 */
export function createLimitsSync(options: LimitsSyncOptions): () => Promise<void> {
	const { db, controller, logger } = options;
	const now = options.now ?? (() => new Date());
	const gate = createRetryGate<string>({ now, restSeconds: LIMITS_RETRY_SECONDS });

	return async function tick(): Promise<void> {
		try {
			const site = await db
				.selectFrom("settings")
				.select(SITE_LIMIT_COLUMNS)
				.where("id", "=", 1)
				.executeTakeFirst();
			// The API writes the settings row at its first start; until then nothing is known.
			if (!site) return;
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

			for (const row of rows) {
				const config = WorkspaceLimits.safeParse(row.limits_config ?? {});
				if (!config.success || !row.incus_instance_name) continue;
				const throttle = NetworkThrottle.nullable().safeParse(row.network_throttle);
				// A throttle that cannot be read must not stop every other limit reaching the instance.
				if (!throttle.success) {
					logger.error(
						{ workspaceId: row.id, errorCode: "NETWORK_THROTTLE_INVALID" },
						"network throttle unreadable, applying limits without it",
					);
				}
				const wanted = instanceLimits(
					config.data,
					site,
					throttle.success ? throttle.data : null,
				);
				if (sameInstanceLimits(row.limits_applied, wanted)) continue;
				if (gate.isResting(row.id, JSON.stringify(wanted))) continue;
				await applyOne(row.id, row.incus_instance_name, wanted, row.limits_applied);
			}
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "limits sync failed");
		}
	};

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
