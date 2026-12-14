import { z } from "zod";

/**
 * The parts of Incus replies the controller reads, checked by
 * `IncusClient.get`. Incus can write an empty Go map, list or pointer as
 * null, so optional ones of those accept null as well as absence.
 */

const StringMap = z.record(z.string(), z.string());

/** `GET /1.0/images/aliases/<name>`. */
export const ImageAlias = z.object({ target: z.string() });

/** The same alias read where a missing or empty target means "no image". */
export const ImageAliasMaybe = z.object({ target: z.unknown() });

/** `GET /1.0/images/<fingerprint>`. */
export const Image = z.object({
	properties: z.record(z.string(), z.unknown()).nullish(),
});

const NetworkAddress = z.object({
	family: z.string(),
	address: z.string(),
	scope: z.string(),
});

/** `GET /1.0/instances/<name>/state`, also nested as `state` at recursion=2. */
export const InstanceState = z.object({
	status: z.string().optional(),
	pid: z.number().optional(),
	cpu: z.object({ usage: z.number().optional() }).nullish(),
	memory: z
		.object({ usage: z.number().optional(), total: z.number().optional() })
		.nullish(),
	network: z
		.record(
			z.string(),
			z.object({
				addresses: z.array(NetworkAddress).nullish(),
				/** From the workspace's side: received is what it downloaded. */
				counters: z
					.object({
						bytes_received: z.number().optional(),
						bytes_sent: z.number().optional(),
					})
					.nullish(),
			}),
		)
		.nullish(),
});

/** A state read whose `status` the caller depends on. */
export const RunningState = InstanceState.extend({ status: z.string() });

/**
 * An instance as Incus accepts it back in a PUT, which replaces the whole
 * instance: a field missing here would be wiped there, so all are required.
 */
export const WritableInstance = z.object({
	architecture: z.string(),
	config: StringMap,
	devices: z.record(z.string(), StringMap),
	ephemeral: z.boolean(),
	profiles: z.array(z.string()),
	stateful: z.boolean(),
	description: z.string(),
});
export type WritableInstance = z.infer<typeof WritableInstance>;

/** `GET /1.0/instances/<name>`. */
export const Instance = z.object({
	architecture: z.string().optional(),
	config: StringMap.nullish(),
	devices: z.record(z.string(), StringMap).nullish(),
	ephemeral: z.boolean().optional(),
	profiles: z.array(z.string()).nullish(),
	stateful: z.boolean().optional(),
	description: z.string().optional(),
	status: z.string().optional(),
	expanded_config: StringMap.nullish(),
	expanded_devices: z.record(z.string(), StringMap).nullish(),
});
export type Instance = z.infer<typeof Instance>;

/** One entry of `GET /1.0/instances?recursion=1|2`. */
const ListedInstance = z.object({
	name: z.string(),
	status: z.string(),
	config: StringMap.nullish(),
	expanded_config: StringMap.nullish(),
	expanded_devices: z.record(z.string(), StringMap).nullish(),
	state: InstanceState.nullish(),
});
export const InstanceList = z.array(ListedInstance);

/** `GET /1.0/storage-pools/<pool>/volumes/custom/<name>`. */
export const StorageVolume = z.object({
	name: z.string().optional(),
	created_at: z.string().optional(),
	config: StringMap.nullish(),
	used_by: z.array(z.string()).nullish(),
});

/** A volume or snapshot listing at recursion=1. */
export const VolumeList = z.array(StorageVolume.extend({ name: z.string() }));

/** `GET /1.0/storage-pools/<pool>/volumes/custom/<name>/state`. */
export const VolumeState = z
	.object({ usage: z.object({ used: z.number().optional() }).nullish() })
	.nullish();

/** `GET /1.0/resources`. */
export const HostResources = z.object({
	cpu: z.object({ total: z.number().optional() }).nullish(),
	memory: z
		.object({ used: z.number().optional(), total: z.number().optional() })
		.nullish(),
});

/** `GET /1.0/storage-pools/<pool>/resources`. */
export const PoolResources = z.object({
	space: z
		.object({ used: z.number().optional(), total: z.number().optional() })
		.nullish(),
});

/** `GET /1.0/profiles/<name>`. */
export const Profile = z.object({
	config: z.record(z.string(), z.unknown()).nullish(),
	devices: z.record(z.string(), StringMap).nullish(),
});

/** `GET /1.0/networks/<name>`. */
export const Network = z.object({
	type: z.string().optional(),
	managed: z.boolean().optional(),
	config: StringMap.nullish(),
});

/** `GET /1.0/networks/<name>/leases`: what the host's DHCP server handed out. */
export const NetworkLeases = z
	.array(z.object({ hwaddr: z.string(), address: z.string() }))
	.nullable();

/** Two device property maps with the same keys and values; both absent counts as the same. */
export function sameProps(
	a: Record<string, string> | null | undefined,
	b: Record<string, string> | null | undefined,
): boolean {
	if (!a || !b) return !a && !b;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}
