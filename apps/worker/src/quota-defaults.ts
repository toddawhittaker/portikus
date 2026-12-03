import type { ReconcileConfig } from "./reconcile.js";
import type { RecoveryConfig } from "./recovery.js";

/** The Docker size an administrator set on the row, else the default (SPEC.md §20.1). */
export function dockerGiBOf(
	quota: { dockerGiB?: number } | null,
	config: Pick<ReconcileConfig, "WORKSPACE_DOCKER_SIZE_GIB">,
): number {
	return quota?.dockerGiB ?? config.WORKSPACE_DOCKER_SIZE_GIB;
}

/** The recovery allowance an administrator set on the row, else the default (SPEC.md §15.7). */
export function recoveryGiBOf(
	quota: { recoveryGiB?: number } | null,
	config: Pick<RecoveryConfig, "WORKSPACE_RECOVERY_SIZE_GIB">,
): number {
	return quota?.recoveryGiB ?? config.WORKSPACE_RECOVERY_SIZE_GIB;
}
