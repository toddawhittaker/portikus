import { WorkspaceLimits } from "@portikus/contracts";
import { type Database, recordAudit } from "@portikus/db";
import { errorMessage, type Logger } from "@portikus/observability";
import { type Kysely, sql } from "kysely";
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
 * Build the tick that sets each workspace's own CPU, memory, process and
 * network limits on its instance (SPEC.md sections 19.4, 20.1). The API writes
 * `limits_config`; this compares it with `limits_applied`, asks the
 * controller to set the instance keys (a missing key removes the instance's
 * own value, so the profile applies), and records the result. Incus applies
 * the keys live to a running container, so any state is applied except
 * `provisioning`, where the instance may not exist yet. An `error` row is
 * included: a start the isolation check refused over a stale capped eth0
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
			const rows = await db
				.selectFrom("workspaces")
				.select(["id", "incus_instance_name", "limits_config", "limits_applied"])
				.where("incus_instance_name", "is not", null)
				.where("state", "!=", "provisioning")
				.where(
					sql<boolean>`coalesce(limits_config, '{}'::jsonb) is distinct from coalesce(limits_applied, '{}'::jsonb)`,
				)
				.execute();

			for (const row of rows) {
				const parsed = WorkspaceLimits.safeParse(row.limits_config ?? {});
				if (!parsed.success || !row.incus_instance_name) continue;
				const key = JSON.stringify(parsed.data);
				if (gate.isResting(row.id, key)) continue;
				await applyOne(
					row.id,
					row.incus_instance_name,
					parsed.data,
					row.limits_applied,
				);
			}
		} catch (e) {
			logger.warn({ error: errorMessage(e) }, "limits sync failed");
		}
	};

	async function applyOne(
		id: string,
		instance: string,
		wanted: WorkspaceLimits,
		applied: WorkspaceLimits | null,
	): Promise<void> {
		const key = JSON.stringify(wanted);
		try {
			await controller.setLimits(instance, {
				cpu: wanted.cpu ?? null,
				memoryMiB: wanted.memoryMiB ?? null,
				processes: wanted.processes ?? null,
				networkMbit: wanted.networkMbit ?? null,
			});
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

		// Only record what was applied if nobody changed the wanted limits meanwhile.
		const updated = await db
			.updateTable("workspaces")
			.set({ limits_applied: key })
			.where("id", "=", id)
			.where(sql<boolean>`coalesce(limits_config, '{}'::jsonb) = ${key}::jsonb`)
			.executeTakeFirst();
		if (Number(updated.numUpdatedRows) === 0) return;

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
