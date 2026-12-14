import { readFile } from "node:fs/promises";
import {
	type VolumeUse,
	WORKSPACE_INSTANCE_PATTERN,
	WORKSPACE_VOLUME_PATTERN,
} from "@portikus/contracts";

/** Written every minute by the lvm role's root timer (ADR 0034). */
export const THIN_VOLUMES_STATUS_PATH = "/run/portikus-thin-volumes.json";

/**
 * A root timer's status file older than this is ignored, since its timer has
 * stopped. The thin-pool and thin-volume files share one timer.
 */
export const ROOT_STATUS_MAX_AGE_MS = 5 * 60_000;

/** Incus's LVM driver doubles each hyphen in a project or volume name. */
const fromLvName = (name: string) => name.replaceAll("--", "-");
const toLvName = (name: string) => name.replaceAll("-", "--");

const KIND_FIELD = {
	home: "homeBytes",
	docker: "dockerBytes",
	recovery: "recoveryBytes",
} as const satisfies Record<string, keyof VolumeUse>;

/**
 * Each workspace's pool blocks by volume, keyed by instance name, from the
 * host's thin-volume status file; null when the file is missing, unreadable
 * or stale. Only the workspace's root and its home, Docker and recovery
 * volumes count: snapshots, kept homes, images and the seed are left out,
 * since their names never match a workspace volume once unescaped.
 */
export async function readVolumeUse(
	now: Date,
	project: string,
	path = THIN_VOLUMES_STATUS_PATH,
): Promise<Record<string, VolumeUse> | null> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return null;
	}
	const { observedAt, volumes } = (parsed ?? {}) as Record<string, unknown>;
	if (typeof observedAt !== "string" || typeof volumes !== "object" || !volumes)
		return null;
	const age = now.getTime() - Date.parse(observedAt);
	if (!(age <= ROOT_STATUS_MAX_AGE_MS)) return null;

	const rootPrefix = `containers_${toLvName(project)}_`;
	const customPrefix = `custom_${toLvName(project)}_`;
	const result: Record<string, VolumeUse> = {};
	const entry = (instance: string): VolumeUse => {
		result[instance] ??= {
			rootBytes: 0,
			homeBytes: 0,
			dockerBytes: 0,
			recoveryBytes: 0,
		};
		return result[instance];
	};
	for (const [lv, bytes] of Object.entries(volumes)) {
		if (!Number.isSafeInteger(bytes) || (bytes as number) < 0) continue;
		const value = bytes as number;
		if (lv.startsWith(rootPrefix)) {
			const instance = fromLvName(lv.slice(rootPrefix.length));
			if (WORKSPACE_INSTANCE_PATTERN.test(instance)) entry(instance).rootBytes = value;
		} else if (lv.startsWith(customPrefix)) {
			const volume = fromLvName(lv.slice(customPrefix.length));
			if (!WORKSPACE_VOLUME_PATTERN.test(volume)) continue;
			const cut = volume.lastIndexOf("-");
			const kind = volume.slice(cut + 1) as keyof typeof KIND_FIELD;
			entry(volume.slice(0, cut))[KIND_FIELD[kind]] = value;
		}
	}
	return result;
}
