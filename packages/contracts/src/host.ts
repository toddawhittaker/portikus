import { z } from "zod";
import { AliasImage, MAX_QUOTA_GIB, ProfileLimits } from "./admin.js";
import { VolumeUse } from "./usage-window.js";

const bytes = z.number().int().nonnegative();
const perSecond = z.number().nonnegative();

/**
 * Host CPU, network and disk rates, as deltas between two controller readings
 * (SPEC.md section 25.6). Null on the first reading after a restart and
 * when a counter went backwards.
 */
export const HostRates = z.object({
	cpuPercent: z.number().min(0).max(100),
	netRxBytesPerSecond: perSecond,
	netTxBytesPerSecond: perSecond,
	diskReadBytesPerSecond: perSecond,
	diskWriteBytesPerSecond: perSecond,
});
export type HostRates = z.infer<typeof HostRates>;

/** One traffic-shaping class on the VM's uplink (SPEC.md section 23.6). */
export const ShapingClass = z.object({
	rateMbit: z.number().int().positive(),
	/** Bytes the class has sent since its qdisc was set up. */
	sentBytes: bytes,
	drops: bytes,
});
export type ShapingClass = z.infer<typeof ShapingClass>;

/** The shaping status file the host writes each minute (SPEC.md section 23.6). */
export const ShapingStatus = z.object({
	observedAt: z.string().datetime(),
	classes: z.object({
		/** Null when that class is off. */
		tunnel: ShapingClass.nullable(),
		workspaces: ShapingClass.nullable(),
	}),
});
export type ShapingStatus = z.infer<typeof ShapingStatus>;

/**
 * One look at the platform VM, taken by the controller for `GET /host`
 * (SPEC.md §19.2, §25.6). Aggregates only: no process list, no command
 * lines, nothing from inside a workspace (SPEC.md §20.2).
 */
export const HostSnapshot = z.object({
	observedAt: z.string().datetime(),
	/** 1, 5 and 15 minute load averages from `/proc/loadavg`. */
	loadAverage: z.tuple([
		z.number().nonnegative(),
		z.number().nonnegative(),
		z.number().nonnegative(),
	]),
	cpuCount: z.number().int().positive(),
	memory: z.object({ usedBytes: bytes, totalBytes: bytes }),
	pool: z.object({
		name: z.string().min(1),
		usedBytes: bytes,
		totalBytes: bytes,
		/**
		 * The thin pool's metadata use from the host's status file; null when
		 * the file is missing, unreadable or stale. Older samples lack it.
		 */
		metadataPercent: z.number().nonnegative().nullable().default(null),
	}),
	/** The shared workspace profile's limits, as Incus spells them. */
	profileLimits: ProfileLimits,
	/** The image the `portikus` alias points to. */
	image: AliasImage,
	instances: z.array(
		z.object({
			name: z.string().min(1),
			imageFingerprint: z.string().nullable(),
			/** `image.serial`; null on instances from images that lack it. */
			imageSerial: z.string().nullable(),
		}),
	),
	/** Null in older samples. */
	rates: HostRates.nullable().default(null),
	/**
	 * Each workspace's thin-volume use by instance name, from the host's
	 * status file; null when it is missing or stale, and in older samples.
	 */
	volumes: z.record(z.string(), VolumeUse).nullable().default(null),
	/** The VM's upload shaping classes; null when shaping is off or unknown, and in older samples. */
	shaping: ShapingStatus.nullable().default(null),
});
export type HostSnapshot = z.infer<typeof HostSnapshot>;

/** The Health tab warns and administrators are told at this fill (SPEC.md §20.1). */
export const POOL_WARN_PERCENT = 70;

/** New workspaces are refused at this fill (SPEC.md §20.1). */
export const POOL_FULL_PERCENT = 90;

/**
 * How full the storage pool is: the larger of data and metadata use, in
 * percent, since the pool stops taking writes when either fills.
 */
export function poolFillPercent(pool: {
	usedBytes: number;
	totalBytes: number;
	metadataPercent: number | null;
}): number {
	const data = pool.totalBytes > 0 ? (pool.usedBytes / pool.totalBytes) * 100 : 0;
	return Math.max(data, pool.metadataPercent ?? 0);
}

/**
 * What the worker stores in `health_samples.sample` every 60 seconds. A row
 * is written even when the controller cannot be reached, so its age doubles
 * as the worker's heartbeat.
 */
export const HealthSample = z.object({
	controller: z.object({
		reachable: z.boolean(),
		errorCode: z.string().nullable(),
	}),
	host: HostSnapshot.nullable(),
	/** Workspaces the database says are running; null in older samples. */
	runningWorkspaces: z.number().int().nonnegative().nullable().default(null),
});
export type HealthSample = z.infer<typeof HealthSample>;

const quotaGiB = z.number().int().positive().max(MAX_QUOTA_GIB);

/** Body of `POST /instances/:name/volumes` on the controller. Grow only. */
export const GrowVolumesRequest = z
	.object({ homeGiB: quotaGiB, dockerGiB: quotaGiB })
	.strict();
export type GrowVolumesRequest = z.infer<typeof GrowVolumesRequest>;

/** The sizes the volumes have after the request. */
export const GrowVolumesResponse = z.object({ homeGiB: quotaGiB, dockerGiB: quotaGiB });
export type GrowVolumesResponse = z.infer<typeof GrowVolumesResponse>;
