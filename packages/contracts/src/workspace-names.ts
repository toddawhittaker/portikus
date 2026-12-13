/**
 * A workspace's Incus names. The instance is `ws-` and the first 24 hex
 * digits of the workspace id (SPEC.md section 24.9); each of its volumes is
 * the instance name and the volume's kind.
 */
const INSTANCE = "ws-[0-9a-f]{24}";

export const WORKSPACE_INSTANCE_PATTERN = new RegExp(`^${INSTANCE}$`);
/** The workspace's own volumes: the only kind a snapshot is deleted from. */
export const WORKSPACE_VOLUME_PATTERN = new RegExp(
	`^${INSTANCE}-(home|docker|recovery)$`,
);
/** A home kept by Replace home. */
export const KEPT_HOME_VOLUME_PATTERN = new RegExp(
	`^${INSTANCE}-home-replaced-[0-9]{1,20}$`,
);

export function workspaceInstanceName(workspaceId: string): string {
	return `ws-${workspaceId.replace(/-/g, "").slice(0, 24)}`;
}

/** `home-import` is the scratch volume an imported home lands in before it replaces `home`. */
export type WorkspaceVolumeKind = "home" | "docker" | "recovery" | "home-import";

export function workspaceVolumeName(
	instance: string,
	kind: WorkspaceVolumeKind,
): string {
	return `${instance}-${kind}`;
}

/** Every home kept by Replace home starts with this. */
export function keptHomePrefix(instance: string): string {
	return `${instance}-home-replaced-`;
}

/** The name Replace home gives the home it keeps, stamped in Unix seconds. */
export function keptHomeVolumeName(instance: string, atMs: number): string {
	return `${keptHomePrefix(instance)}${Math.floor(atMs / 1000)}`;
}
