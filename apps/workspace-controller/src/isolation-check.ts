// Before a start: the instance's effective Incus settings must match the production profile (SPEC.md 24.4, 24.5).
import { type VolumeExpectation, volumeProblem } from "./host.js";
import { IncusError } from "./incus.js";
import { Instance, InstanceList, Network } from "./incus-shapes.js";
import { type IdmapEntry, parseIdmap } from "./processes.js";
import {
	dockerDevice,
	enc,
	homeDevice,
	type ProviderHost,
	recoveryDevice,
} from "./provider-host.js";

/** The read-only host trees the production profile mounts, by device name. */
const HOST_MOUNTS: Record<string, Record<string, string>> = {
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

/**
 * Every `security.*` key the effective config may hold, with its only
 * allowed value. Those marked required must be set: Incus's own default
 * for them is the unsafe one.
 */
const SECURITY_KEYS: Record<string, { value: string; required: boolean }> = {
	"security.nesting": { value: "true", required: false },
	"security.privileged": { value: "false", required: false },
	"security.idmap.isolated": { value: "true", required: true },
	"security.syscalls.intercept.mknod": { value: "true", required: false },
	"security.syscalls.intercept.setxattr": { value: "true", required: false },
	"security.guestapi": { value: "false", required: true },
};

/** The keys the workspace NIC may carry; the two filters are required. */
const NIC_KEYS = new Set([
	"type",
	"nictype",
	"parent",
	"security.mac_filtering",
	"security.ipv4_filtering",
	"limits.ingress",
	"limits.egress",
]);

const ROOT_KEYS = new Set(["type", "path", "pool", "size"]);

/**
 * Refuse to start a workspace whose effective settings differ from the
 * production profile. Nothing is corrected here: a difference is drift the
 * administrator must look at, and the message says what it is.
 */
export async function checkIsolation(
	host: ProviderHost,
	name: string,
	signal?: AbortSignal,
): Promise<void> {
	const inst = await host.client.get(`/1.0/instances/${enc(name)}`, Instance, signal);
	const problem =
		configProblem(inst) ??
		devicesProblem(host, name, inst) ??
		(await bridgeProblem(host, inst, signal)) ??
		(await idmapProblem(host, name, inst, signal));
	if (problem !== null) {
		host.log.error({ instance: name, problem }, "workspace isolation check failed");
		throw new IncusError(
			"OPERATION_FAILED",
			`workspace ${name} was not started because its isolation differs from ` +
				`the production profile: ${problem}`,
		);
	}
}

function configProblem(inst: Instance): string | null {
	for (const key of Object.keys(inst.config ?? {})) {
		if (key.startsWith("security.") || key.startsWith("raw.")) {
			return `the instance sets ${key} itself`;
		}
	}
	const expanded = inst.expanded_config ?? {};
	for (const [key, value] of Object.entries(expanded)) {
		if (key.startsWith("raw.")) return `${key} is set`;
		if (!key.startsWith("security.")) continue;
		const allowed = SECURITY_KEYS[key];
		if (!allowed) return `${key} is set`;
		if (value !== allowed.value) return `${key} is ${value}, not ${allowed.value}`;
	}
	for (const [key, allowed] of Object.entries(SECURITY_KEYS)) {
		if (allowed.required && expanded[key] === undefined) return `${key} is not set`;
	}
	return null;
}

function devicesProblem(
	host: ProviderHost,
	name: string,
	inst: Instance,
): string | null {
	const devices = inst.expanded_devices ?? {};
	const volumes: Record<string, Record<string, string>> = {
		home: homeDevice(host, name),
		docker: dockerDevice(host, name),
		recovery: recoveryDevice(host, name),
	};
	if (!devices.eth0) return "it has no eth0 network device";
	if (!devices.root) return "it has no root disk";
	for (const [device, props] of Object.entries(devices)) {
		const expected = HOST_MOUNTS[device] ?? volumes[device];
		if (expected) {
			if (!sameProps(props, expected))
				return `device ${device} is not as the profile sets it`;
		} else if (device === "eth0") {
			const nic = nicProblem(props);
			if (nic !== null) return nic;
		} else if (device === "root") {
			const extra = Object.keys(props).find((k) => !ROOT_KEYS.has(k));
			if (extra !== undefined) return `root disk sets ${extra}`;
			if (props.type !== "disk" || props.path !== "/" || props.pool !== host.pool) {
				return "root disk is not on the workspace pool";
			}
		} else {
			return `device ${device} is not in the production profile`;
		}
	}
	return null;
}

function nicProblem(props: Record<string, string>): string | null {
	const extra = Object.keys(props).find((k) => !NIC_KEYS.has(k));
	if (extra !== undefined) return `eth0 sets ${extra}`;
	if (props.type !== "nic" || props.nictype !== "bridged" || !props.parent) {
		return "eth0 is not a bridged NIC";
	}
	if (props["security.mac_filtering"] !== "true") return "eth0 has MAC filtering off";
	if (props["security.ipv4_filtering"] !== "true") return "eth0 has IPv4 filtering off";
	return null;
}

function sameProps(a: Record<string, string>, b: Record<string, string>): boolean {
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/** The bridge must be managed, carry the workspace ACL, and have no IPv6 (SPEC.md 23.5). */
async function bridgeProblem(
	host: ProviderHost,
	inst: Instance,
	signal?: AbortSignal,
): Promise<string | null> {
	const bridge = inst.expanded_devices?.eth0?.parent ?? "";
	const net = await host.client.get(`/1.0/networks/${enc(bridge)}`, Network, signal);
	const config = net.config ?? {};
	if (net.type !== "bridge" || net.managed !== true) {
		return `eth0's parent ${bridge} is not a managed bridge`;
	}
	if (!config["security.acls"]) return `bridge ${bridge} has no network ACL`;
	if (config["ipv6.address"] !== "none") return `bridge ${bridge} has IPv6 enabled`;
	return null;
}

/**
 * The ID map the next start uses must exist and share no host ID with any
 * other instance's current or next map, so root in one workspace is never
 * an ID that owns another's files.
 */
async function idmapProblem(
	host: ProviderHost,
	name: string,
	inst: Instance,
	signal?: AbortSignal,
): Promise<string | null> {
	const own = parseIdmap(inst.config?.["volatile.idmap.next"]);
	if (own.length === 0) return "it has no ID map for its next start";
	const others = await host.client.get(
		"/1.0/instances?recursion=1",
		InstanceList,
		signal,
	);
	for (const other of others) {
		if (other.name === name) continue;
		const maps = [
			...parseIdmap(other.config?.["volatile.idmap.current"]),
			...parseIdmap(other.config?.["volatile.idmap.next"]),
		];
		if (maps.some((m) => own.some((o) => overlaps(o, m)))) {
			return `its ID map overlaps instance ${other.name}'s`;
		}
	}
	return null;
}

function overlaps(a: IdmapEntry, b: IdmapEntry): boolean {
	return a.Hostid < b.Hostid + b.Maprange && b.Hostid < a.Hostid + a.Maprange;
}

/**
 * Refuse to use an existing storage volume that is shared, or whose quota
 * differs from the workspace's. `action` completes "was not ..." in the
 * administrator's message. Nothing is corrected: the volume is left as found.
 */
export async function checkVolume(
	host: ProviderHost,
	volume: string,
	want: VolumeExpectation,
	action: "provisioned" | "started",
	signal?: AbortSignal,
): Promise<void> {
	const problem = await volumeProblem(host.client, host.pool, volume, want, signal);
	if (problem === null) return;
	host.log.error({ instance: want.instance, problem }, "workspace volume check failed");
	throw new IncusError(
		"OPERATION_FAILED",
		`workspace ${want.instance} was not ${action} because ${problem}`,
	);
}
