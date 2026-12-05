// A workspace's address as the host assigned it, never as the container reports it (SPEC.md 23.5).
import type { IncusClient } from "./incus.js";
import { NetworkLeases } from "./incus-shapes.js";
import { enc } from "./provider-host.js";

/** The parts of an instance that say which bridge and MAC its NIC has. */
export interface NicOwner {
	expanded_config?: Record<string, string> | null;
	expanded_devices?: Record<string, Record<string, string>> | null;
}

export type Lease = { hwaddr: string; address: string };

/** The bridge the instance's eth0 sits on, if it has one. */
export function bridgeOf(inst: NicOwner): string | undefined {
	return inst.expanded_devices?.eth0?.parent || undefined;
}

/** Every lease on a bridge, from the host's DHCP server. */
export async function readLeases(
	client: Pick<IncusClient, "get">,
	bridge: string,
	signal?: AbortSignal,
): Promise<Lease[]> {
	return (
		(await client.get(`/1.0/networks/${enc(bridge)}/leases`, NetworkLeases, signal)) ??
		[]
	);
}

/**
 * The one IPv4 address leased to the instance's eth0 MAC. Null when there
 * is none, and "ambiguous" when there is more than one, which callers must
 * treat as no address: the host cannot say which is the workspace's.
 */
export function leasedIpv4(
	inst: NicOwner,
	leases: Lease[],
): string | null | "ambiguous" {
	const mac = inst.expanded_config?.["volatile.eth0.hwaddr"]?.toLowerCase();
	if (!mac) return null;
	const found = new Set(
		leases
			.filter((l) => l.hwaddr.toLowerCase() === mac && !l.address.includes(":"))
			.map((l) => l.address),
	);
	if (found.size > 1) return "ambiguous";
	return [...found][0] ?? null;
}
