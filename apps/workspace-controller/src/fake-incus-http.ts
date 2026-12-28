import type * as http from "node:http";
import { DEFAULT_INCUS_NETWORK } from "@portikus/config";

/** Replies shaped like the Incus REST API, for tests that fake it on a socket. */

export function respond(res: http.ServerResponse, status: number, body: unknown): void {
	// Incus sends an ETag on every instance read; the start's allowance check needs one.
	res.writeHead(status, { "Content-Type": "application/json", ETag: '"e1"' });
	res.end(JSON.stringify(body));
}

export function readBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => resolve(Buffer.concat(chunks).toString()));
	});
}

export function runningWithAddress(address: string) {
	return {
		status: "Running",
		network: {
			eth0: {
				addresses: [{ family: "inet", address, scope: "global" }],
			},
		},
	};
}

export function sync(metadata: unknown) {
	return {
		type: "sync",
		status: "Success",
		status_code: 200,
		metadata,
	};
}

export function incusError(
	res: http.ServerResponse,
	code: number,
	error: string,
): void {
	respond(res, code, {
		type: "error",
		status: "Failure",
		status_code: code,
		error,
		error_code: code,
	});
}

/** The bridge and MAC of every fake production-profile workspace. */
const TEST_BRIDGE = DEFAULT_INCUS_NETWORK;
export const TEST_MAC = "00:16:3e:aa:bb:cc";

/** An isolated ID map at `base`, as Incus stores it. */
export function idmapAt(base: number): string {
	return JSON.stringify([
		{ Isuid: true, Isgid: false, Hostid: base, Nsid: 0, Maprange: 65536 },
		{ Isuid: false, Isgid: true, Hostid: base, Nsid: 0, Maprange: 65536 },
	]);
}

/** The profile's devices and settings, as they appear expanded into each workspace. */
export const PROFILE_DEVICES: Record<string, Record<string, string>> = {
	eth0: {
		type: "nic",
		nictype: "bridged",
		parent: TEST_BRIDGE,
		"security.mac_filtering": "true",
		"security.ipv4_filtering": "true",
		"security.ipv6_filtering": "true",
		"limits.ingress": "100Mbit",
		"limits.egress": "100Mbit",
	},
	root: {
		type: "disk",
		path: "/",
		pool: "mypool",
		size: "10GiB",
		"limits.read": "50MB",
		"limits.write": "50MB",
	},
	agent: {
		type: "disk",
		source: "/usr/lib/portikus/workspace-agent",
		path: "/opt/portikus/workspace-agent",
		readonly: "true",
	},
	"coding-agents": {
		type: "disk",
		source: "/var/lib/portikus/coding-agents",
		path: "/opt/portikus/coding-agents",
		readonly: "true",
	},
};

const PROFILE_CONFIG: Record<string, string> = {
	"security.nesting": "true",
	"security.privileged": "false",
	"security.idmap.isolated": "true",
	"security.syscalls.intercept.mknod": "true",
	"security.syscalls.intercept.setxattr": "true",
	"security.guestapi": "false",
	"boot.autostart": "false",
	"user.portikus.cpu_limit": "4",
	"limits.cpu": "8",
	"limits.cpu.allowance": "400ms/100ms",
	"limits.memory": "6GiB",
	"limits.processes": "2000",
};

/** A production-profile instance read, with the instance's own devices and config on top. */
export function isolatedInstance(
	devices: Record<string, Record<string, string>> = {},
	config: Record<string, string> = {},
): {
	config: Record<string, string>;
	devices: Record<string, Record<string, string>>;
	expanded_config: Record<string, string>;
	expanded_devices: Record<string, Record<string, string>>;
} {
	const own: Record<string, string> = {
		"volatile.eth0.hwaddr": TEST_MAC,
		"volatile.idmap.next": idmapAt(1_000_000),
		...config,
	};
	return {
		config: own,
		devices,
		expanded_config: { ...PROFILE_CONFIG, ...own },
		expanded_devices: { ...PROFILE_DEVICES, ...devices },
	};
}

/** The host's side of a fake workspace network: the bridge, its leases and the other instances. */
export interface FakeHostNetwork {
	bridge: { type: string; managed: boolean; config: Record<string, string> };
	/** The workspace profile as Incus serves it. */
	profile: {
		config: Record<string, string>;
		devices?: Record<string, Record<string, string>>;
	};
	leases: Array<{ hwaddr: string; address: string; type?: string }>;
	/** Null leaves the instance list to the test's own handler. */
	others: Array<{
		name: string;
		status: string;
		config: Record<string, string>;
		expanded_config?: Record<string, string>;
	}> | null;
}

export function fakeHostNetwork(address = "127.0.0.1"): FakeHostNetwork {
	return {
		bridge: {
			type: "bridge",
			managed: true,
			config: {
				"ipv4.address": "10.200.0.1/24",
				"ipv6.address": "none",
				"security.acls": `${TEST_BRIDGE}-acl`,
				"security.acls.default.ingress.action": "drop",
				"security.acls.default.egress.action": "drop",
			},
		},
		profile: { config: { ...PROFILE_CONFIG } },
		leases: [{ hwaddr: TEST_MAC, address, type: "dynamic" }],
		others: [
			{
				name: "ws-other",
				status: "Running",
				config: { "volatile.idmap.current": idmapAt(1_065_536) },
			},
		],
	};
}

/**
 * Answer the host-side reads a start makes: the profile, the bridge, its
 * leases and the instance list for the ID map check. False when the
 * request is not one.
 */
export function serveHostNetwork(
	net: FakeHostNetwork,
	req: http.IncomingMessage,
	res: http.ServerResponse,
): boolean {
	if (req.method !== "GET") return false;
	const url = new URL(req.url ?? "/", "http://incus");
	if (url.pathname === "/1.0/profiles/workspace") {
		respond(res, 200, sync(net.profile));
	} else if (url.pathname === `/1.0/networks/${TEST_BRIDGE}`) {
		respond(res, 200, sync(net.bridge));
	} else if (url.pathname === `/1.0/networks/${TEST_BRIDGE}/leases`) {
		respond(res, 200, sync(net.leases));
	} else if (
		net.others !== null &&
		url.pathname === "/1.0/instances" &&
		url.searchParams.get("recursion") === "1"
	) {
		respond(res, 200, sync(net.others));
	} else {
		return false;
	}
	return true;
}
