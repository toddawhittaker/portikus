import { readFile } from "node:fs/promises";
import {
	type GrowVolumesRequest,
	type GrowVolumesResponse,
	type HostSnapshot,
	QUOTA_SHRINK_MESSAGE,
	VOLUME_CREATE_TIMEOUT_MS,
	workspaceVolumeName,
} from "@portikus/contracts";
import type { z } from "zod";
import { CPU_LIMIT_KEY } from "./cpu-limit.js";
import { createHostRateReader } from "./host-rates.js";
import { type IncusClient, IncusError } from "./incus.js";
import {
	HostResources,
	Image,
	ImageAliasMaybe,
	InstanceList,
	PoolResources,
	Profile,
	StorageVolume,
} from "./incus-shapes.js";
import { readRootStatusFile } from "./root-status-file.js";
import { readShapingStatus } from "./shaping-status.js";
import { readVolumeUse } from "./volume-use.js";

// One reader per controller process, so each snapshot is a delta against the last.
const readHostRates = createHostRateReader();

export type LoadAverage = [number, number, number];

/** The 1, 5 and 15 minute load averages of the VM the controller runs on. */
export async function readLoadAverage(path = "/proc/loadavg"): Promise<LoadAverage> {
	const text = await readFile(path, "utf8");
	const [one, five, fifteen] = text.trim().split(/\s+/).map(Number);
	if (![one, five, fifteen].every((n) => Number.isFinite(n) && (n as number) >= 0)) {
		throw new IncusError("OPERATION_FAILED", `unreadable load average in ${path}`);
	}
	return [one as number, five as number, fifteen as number];
}

function enc(name: string): string {
	return encodeURIComponent(name);
}

function str(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Take one look at the host for the admin Health tab (SPEC.md §25.6). Every
 * query is a read; the shapes were confirmed on the pilot.
 */
export async function readHostSnapshot(
	client: IncusClient,
	opts: {
		pool: string;
		profile: string;
		imageAlias: string;
		loadAverage?: () => Promise<LoadAverage>;
		rates?: () => Promise<HostSnapshot["rates"]>;
		now?: () => Date;
		/** Tests point this elsewhere. */
		thinPoolStatusPath?: string;
		volumesStatusPath?: string;
		shapingStatusPath?: string;
		signal?: AbortSignal;
	},
): Promise<HostSnapshot> {
	const { signal } = opts;
	const loadAverage = await (opts.loadAverage ?? readLoadAverage)();
	const now = (opts.now ?? (() => new Date()))();

	const resources = await client.get("/1.0/resources", HostResources, signal);
	const pool = await readPoolUse(
		client,
		opts.pool,
		now,
		opts.thinPoolStatusPath,
		signal,
	);
	const profile = await client.get(
		`/1.0/profiles/${enc(opts.profile)}`,
		Profile,
		signal,
	);
	const image = await readCurrentImage(client, opts.imageAlias, signal);
	const instances = await client.get(
		"/1.0/instances?recursion=1",
		InstanceList,
		signal,
	);

	return {
		observedAt: now.toISOString(),
		loadAverage,
		cpuCount: Math.max(1, num(resources.cpu?.total)),
		memory: {
			usedBytes: num(resources.memory?.used),
			totalBytes: num(resources.memory?.total),
		},
		pool: { name: opts.pool, ...pool },
		profileLimits: {
			// The limit, not the visible count; a profile without the key has only the latter.
			cpu: str(profile.config?.[CPU_LIMIT_KEY]) ?? str(profile.config?.["limits.cpu"]),
			memory: str(profile.config?.["limits.memory"]),
			processes: str(profile.config?.["limits.processes"]),
			networkUp: str(profile.devices?.eth0?.["limits.egress"]),
			networkDown: str(profile.devices?.eth0?.["limits.ingress"]),
		},
		image,
		instances: instances.map((inst) => ({
			name: inst.name,
			imageFingerprint: str(inst.config?.["volatile.base_image"]),
			imageSerial: str(inst.config?.["image.serial"]),
		})),
		rates: await (opts.rates ?? readHostRates)(),
		volumes: await readVolumeUse(now, client.project, opts.volumesStatusPath),
		shaping: await readShapingStatus(now, opts.shapingStatusPath),
	};
}

/** Written every minute by the lvm role's root timer (ADR 0034). */
const THIN_POOL_STATUS_PATH = "/run/portikus-thinpool.json";

/**
 * The thin pool's metadata use from the host's status file, or null when the
 * file is missing, unreadable or stale. Incus does not report metadata, and
 * this process cannot run `lvs`.
 */
export async function readThinPoolMetadata(
	now: Date,
	path = THIN_POOL_STATUS_PATH,
): Promise<number | null> {
	const metadataPercent = (await readRootStatusFile(path, now))?.metadataPercent;
	return typeof metadataPercent === "number" &&
		Number.isFinite(metadataPercent) &&
		metadataPercent >= 0
		? metadataPercent
		: null;
}

/** The storage pool's data use from Incus and its metadata use from the status file. */
export async function readPoolUse(
	client: IncusClient,
	pool: string,
	now: Date,
	statusPath?: string,
	signal?: AbortSignal,
): Promise<Omit<HostSnapshot["pool"], "name">> {
	const resources = await client.get(
		`/1.0/storage-pools/${enc(pool)}/resources`,
		PoolResources,
		signal,
	);
	return {
		usedBytes: num(resources.space?.used),
		totalBytes: num(resources.space?.total),
		metadataPercent: await readThinPoolMetadata(now, statusPath),
	};
}

/** The image the alias points to, or nulls when the alias is missing. */
export async function readCurrentImage(
	client: IncusClient,
	alias: string,
	signal?: AbortSignal,
): Promise<HostSnapshot["image"]> {
	let fingerprint: string;
	try {
		const target = await client.get(
			`/1.0/images/aliases/${enc(alias)}`,
			ImageAliasMaybe,
			signal,
		);
		const value = str(target.target);
		if (value === null) return { fingerprint: null, serial: null };
		fingerprint = value;
	} catch (err) {
		if (err instanceof IncusError && err.code === "NOT_FOUND") {
			return { fingerprint: null, serial: null };
		}
		throw err;
	}
	const details = await client.get(`/1.0/images/${enc(fingerprint)}`, Image, signal);
	return { fingerprint, serial: str(details.properties?.serial) };
}

const UNIT_BYTES: Record<string, number> = {
	"": 1,
	B: 1,
	kB: 1e3,
	KB: 1e3,
	MB: 1e6,
	GB: 1e9,
	TB: 1e12,
	KiB: 2 ** 10,
	MiB: 2 ** 20,
	GiB: 2 ** 30,
	TiB: 2 ** 40,
};

/** Bytes in an Incus size string such as "25GiB", or null if it is not one. */
export function parseIncusSize(size: unknown): number | null {
	if (typeof size !== "string") return null;
	const match = /^\s*(\d+(?:\.\d+)?)\s*([A-Za-z]*)\s*$/.exec(size);
	const factor = match ? UNIT_BYTES[match[2] as string] : undefined;
	if (!match || factor === undefined) return null;
	return Number(match[1]) * factor;
}

/** On a seeded Docker volume: the GiB added for the seed, kept on top of the quota. */
export const SEED_SHARE_KEY = "user.portikus.seed-gib";
/** The seed volume's config key holding its `SeedInfo` as JSON. */
export const SEED_INFO_KEY = "user.portikus.seed";

/**
 * Grow a workspace's home and Docker volumes (SPEC.md §20.1). Both sizes are
 * checked before either volume changes, so a shrink leaves both untouched.
 * A volume already at the requested size is left alone, which makes a retry
 * after a partial failure safe. On the pilot's LVM thin pool the filesystem
 * grows while the instance runs. A Docker volume copied from the seed
 * keeps its seed share on top of the requested size.
 */
export async function growVolumes(
	client: IncusClient,
	pool: string,
	name: string,
	sizes: GrowVolumesRequest,
	signal?: AbortSignal,
): Promise<GrowVolumesResponse> {
	const wanted = [
		{ volume: workspaceVolumeName(name, "home"), gib: sizes.homeGiB },
		{ volume: workspaceVolumeName(name, "docker"), gib: sizes.dockerGiB },
	];

	const current: Array<number | null> = [];
	for (const want of wanted) {
		const { volume } = want;
		const info = await client.get(volumePath(pool, volume), StorageVolume, signal);
		const share = Number(info.config?.[SEED_SHARE_KEY] ?? 0);
		if (Number.isInteger(share) && share > 0) want.gib += share;
		const { gib } = want;
		const size = info.config?.size;
		const bytes = parseIncusSize(size);
		// A size we cannot read might be larger than the request, so do not risk a shrink.
		if (size !== undefined && size !== "" && bytes === null) {
			throw new IncusError(
				"OPERATION_FAILED",
				`The current size of ${volume} could not be read.`,
			);
		}
		if (bytes !== null && gib * 2 ** 30 < bytes) {
			throw new IncusError("BAD_REQUEST", QUOTA_SHRINK_MESSAGE);
		}
		current.push(bytes);
	}

	for (const [i, { volume, gib }] of wanted.entries()) {
		if (current[i] === gib * 2 ** 30) continue;
		// PATCH merges into the volume's config, so its volatile keys survive.
		await client.request("PATCH", volumePath(pool, volume), {
			body: { config: { size: `${gib}GiB` } },
			signal,
		});
	}

	return { homeGiB: sizes.homeGiB, dockerGiB: sizes.dockerGiB };
}

/** Refused because a volume is still attached to an instance; answered 409. */
export class VolumeInUseError extends IncusError {
	constructor(volume: string) {
		super("OPERATION_FAILED", `volume ${volume} is in use`);
		this.name = "VolumeInUseError";
	}
}

export function volumePath(pool: string, volume: string): string {
	return `/1.0/storage-pools/${enc(pool)}/volumes/custom/${enc(volume)}`;
}

/**
 * Make a custom volume. Returns true when it already existed, in which case
 * it is left as it is and the caller must check it before adopting it.
 */
export async function ensureVolume(
	client: IncusClient,
	pool: string,
	volName: string,
	sizeGiB: number,
	extraConfig: Record<string, string> = {},
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		await client.request("POST", `/1.0/storage-pools/${enc(pool)}/volumes/custom`, {
			body: {
				name: volName,
				config: { size: `${sizeGiB}GiB`, ...extraConfig },
			},
			signal,
			timeoutMs: VOLUME_CREATE_TIMEOUT_MS,
		});
		return false;
	} catch (err) {
		if (err instanceof IncusError && err.code === "ALREADY_EXISTS") {
			return true;
		}
		throw err;
	}
}

/** What a workspace's volume must be before the workspace may use it. */
export interface VolumeExpectation {
	/** The only instance the volume may be attached to. */
	instance: string;
	/** The quota in GiB, or null when the caller does not know it. */
	gib: number | null;
	/** True for a Docker volume, whose recorded seed share is added to the quota. */
	seeded?: boolean;
}

/**
 * Why an existing volume must not be adopted, or null when it is as
 * expected: attached to no instance but its owner, and limited to no more
 * than the quota (plus a Docker volume's recorded seed share). A smaller
 * volume is accepted: a lowered quota cannot shrink one, and a raised quota
 * is grown after the start. Nothing is corrected.
 * The pool is the one the volume is read from.
 */
export async function volumeProblem(
	client: IncusClient,
	pool: string,
	volume: string,
	want: VolumeExpectation,
	signal?: AbortSignal,
): Promise<string | null> {
	let info: z.infer<typeof StorageVolume>;
	try {
		info = await client.get(volumePath(pool, volume), StorageVolume, signal);
	} catch (err) {
		if (err instanceof IncusError && err.code === "NOT_FOUND") {
			return `volume ${volume} does not exist in pool ${pool}`;
		}
		throw err;
	}

	const own = `/1.0/instances/${enc(want.instance)}`;
	const projectSuffix = `?project=${encodeURIComponent(client.project)}`;
	for (const entry of info.used_by ?? []) {
		const user = entry.endsWith(projectSuffix)
			? entry.slice(0, -projectSuffix.length)
			: entry;
		if (user !== own && !user.startsWith(`${own}/snapshots/`)) {
			return `volume ${volume} is also in use by ${entry}`;
		}
	}

	if (want.gib === null) return null;
	const raw = info.config?.[SEED_SHARE_KEY];
	const share = want.seeded && raw !== undefined ? Number(raw) : 0;
	if (!Number.isInteger(share) || share < 0) {
		return `volume ${volume} records an unreadable seed share (${raw})`;
	}
	const expectedGiB = want.gib + share;
	const size = info.config?.size;
	const bytes = parseIncusSize(size);
	if (bytes === null) {
		return `volume ${volume} has no readable size limit (${size ?? "none"}), at most ${expectedGiB}GiB is allowed`;
	}
	if (bytes > expectedGiB * 2 ** 30) {
		return `volume ${volume} is sized ${size}, more than the ${expectedGiB}GiB allowed`;
	}
	return null;
}

export async function volumeExists(
	client: IncusClient,
	pool: string,
	volume: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		await client.request("GET", volumePath(pool, volume), { signal });
		return true;
	} catch (err) {
		if (err instanceof IncusError && err.code === "NOT_FOUND") return false;
		throw err;
	}
}

export async function deleteVolumeIfPresent(
	client: IncusClient,
	pool: string,
	volume: string,
	signal?: AbortSignal,
): Promise<void> {
	try {
		await client.request("DELETE", volumePath(pool, volume), { signal });
	} catch (err) {
		if (!(err instanceof IncusError && err.code === "NOT_FOUND")) throw err;
	}
}

/**
 * Bytes of reclaimable file cache (`inactive_file`) in an instance's cgroup.
 * Incus reports `memory.current`, which counts page cache, so the resource
 * guard subtracts this to get the working set (ADR 0032).
 */
export async function readInactiveFileBytes(
	project: string,
	instance: string,
	cgroupRoot = "/sys/fs/cgroup",
): Promise<number> {
	// Incus leaves the project out of the cgroup name for the default project.
	const scope = project === "default" ? instance : `${project}_${instance}`;
	const path = `${cgroupRoot}/lxc.payload.${scope}/memory.stat`;
	const text = await readFile(path, "utf8");
	const match = /^inactive_file (\d+)$/m.exec(text);
	if (!match) {
		throw new IncusError("OPERATION_FAILED", `no inactive_file in ${path}`);
	}
	return Number(match[1]);
}
