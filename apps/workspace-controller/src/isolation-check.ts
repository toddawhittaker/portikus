// Before a start: the instance's effective Incus settings must match the production profile (SPEC.md 24.4, 24.5).
import { LimitMemoryMiB, LimitNetworkMbit, LimitProcesses } from "@portikus/contracts";
import {
	CODING_AGENTS_HOST_DIR,
	CODING_AGENTS_WORKSPACE_DIR,
} from "./coding-agent-links.js";
import { type VolumeExpectation, volumeProblem } from "./host.js";
import { IncusError } from "./incus.js";
import { Instance, InstanceList, Network, Profile, sameProps } from "./incus-shapes.js";
import { type IdmapEntry, parseIdmap } from "./processes.js";
import { enc, type ProviderHost, VOLUME_DEVICES } from "./provider-host.js";

/** The read-only host trees the production profile mounts, by device name. */
export const HOST_MOUNTS: Record<string, Record<string, string>> = {
	agent: {
		type: "disk",
		source: "/usr/lib/portikus/workspace-agent",
		path: "/opt/portikus/workspace-agent",
		readonly: "true",
	},
	"coding-agents": {
		type: "disk",
		source: CODING_AGENTS_HOST_DIR,
		path: CODING_AGENTS_WORKSPACE_DIR,
		readonly: "true",
	},
};

/**
 * Every `security.*` key the effective config may hold, with its only
 * allowed value. Those marked required must be set: Incus's own default
 * for them is the unsafe one.
 */
export const SECURITY_KEYS: Record<string, { value: string; required: boolean }> = {
	"security.nesting": { value: "true", required: false },
	"security.privileged": { value: "false", required: false },
	"security.idmap.isolated": { value: "true", required: true },
	"security.syscalls.intercept.mknod": { value: "true", required: false },
	"security.syscalls.intercept.setxattr": { value: "true", required: false },
	"security.guestapi": { value: "false", required: true },
};

/**
 * Keys outside `security.*` the effective config must hold with exactly this
 * value. With autostart off, Incus never starts a workspace when its daemon
 * starts, so after a reboot every workspace starts only through this check.
 */
export const REQUIRED_CONFIG: Record<string, string> = {
	"boot.autostart": "false",
};

/**
 * Limits the profile must set. An instance may set its own only in the form
 * and range an administrator's per-workspace limit is written in (SPEC.md
 * 20.1). The controller writes the CPU keys itself, so those are not here.
 */
export const PROFILE_LIMITS = ["limits.memory", "limits.processes"];

/** Whether `value` is an instance-level limit the platform could have written for `key`. */
function platformLimit(key: string, value: string): boolean {
	if (key === "limits.memory") {
		const mib = /^(\d+)MiB$/.exec(value)?.[1];
		return mib !== undefined && LimitMemoryMiB.safeParse(Number(mib)).success;
	}
	return /^\d+$/.test(value) && LimitProcesses.safeParse(Number(value)).success;
}

/** The keys the workspace NIC may carry; the three filters are required. */
export const NIC_KEYS = new Set([
	"type",
	"nictype",
	"parent",
	"security.mac_filtering",
	"security.ipv4_filtering",
	"security.ipv6_filtering",
	"limits.ingress",
	"limits.egress",
]);

export const ROOT_KEYS = new Set([
	"type",
	"path",
	"pool",
	"size",
	"limits.read",
	"limits.write",
]);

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
	const profile = await host.client.get(
		`/1.0/profiles/${enc(host.profile)}`,
		Profile,
		signal,
	);
	const problem =
		configProblem(inst, profile.config ?? {}) ??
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

/** A key the instance sets itself that only the profile may set. */
function instanceKeyProblem(own: Record<string, string>): string | null {
	for (const [key, value] of Object.entries(own)) {
		if (PROFILE_LIMITS.includes(key)) {
			if (!platformLimit(key, value)) {
				return `the instance sets ${key} to ${value}, which the platform never writes`;
			}
		} else if (
			key.startsWith("security.") ||
			key.startsWith("raw.") ||
			key === "linux.kernel_modules" ||
			key.startsWith("limits.memory") ||
			key.startsWith("limits.kernel.")
		) {
			return `the instance sets ${key} itself`;
		}
	}
	return null;
}

function configProblem(
	inst: Instance,
	profile: Record<string, unknown>,
): string | null {
	const own = inst.config ?? {};
	const ownProblem = instanceKeyProblem(own);
	if (ownProblem !== null) return ownProblem;
	const expanded = inst.expanded_config ?? {};
	for (const [key, value] of Object.entries(expanded)) {
		if (key.startsWith("raw.") || key === "linux.kernel_modules")
			return `${key} is set`;
		if (!key.startsWith("security.")) continue;
		const allowed = SECURITY_KEYS[key];
		if (!allowed) return `${key} is set`;
		if (value !== allowed.value) return `${key} is ${value}, not ${allowed.value}`;
	}
	for (const [key, allowed] of Object.entries(SECURITY_KEYS)) {
		if (allowed.required && expanded[key] === undefined) return `${key} is not set`;
	}
	for (const [key, want] of Object.entries(REQUIRED_CONFIG)) {
		const value = expanded[key];
		if (value === undefined) return `${key} is not ${want}`;
		if (value !== want) return `${key} is ${value}, not ${want}`;
	}
	// Another profile on the instance could raise a limit the workspace profile sets.
	for (const key of PROFILE_LIMITS) {
		const fromProfile = profile[key];
		if (typeof fromProfile !== "string" || fromProfile === "") {
			return `the ${key} profile limit is not set`;
		}
		const want = own[key] ?? fromProfile;
		if (expanded[key] !== want) {
			return `${key} is ${expanded[key] ?? "not set"}, not the ${want} in effect`;
		}
	}
	return null;
}

function devicesProblem(
	host: ProviderHost,
	name: string,
	inst: Instance,
): string | null {
	const devices = inst.expanded_devices ?? {};
	const volumes = Object.fromEntries(
		Object.entries(VOLUME_DEVICES).map(([kind, device]) => [kind, device(host, name)]),
	);
	if (!devices.eth0) return "it has no eth0 network device";
	if (!devices.root) return "it has no root disk";
	const ownNic = ownNicProblem(inst.devices?.eth0);
	if (ownNic !== null) return ownNic;
	for (const [device, props] of Object.entries(devices)) {
		const expected = HOST_MOUNTS[device] ?? volumes[device];
		if (expected) {
			if (!sameProps(props, expected))
				return `device ${device} is not as the profile sets it`;
		} else if (device === "eth0") {
			const nic = nicProblem(props);
			if (nic !== null) return nic;
		} else if (device === "root") {
			const root = rootDiskProblem(host, props);
			if (root !== null) return root;
		} else {
			return `device ${device} is not in the production profile`;
		}
	}
	return null;
}

/** The root disk keeps only the allowed keys, sits on the workspace pool, and carries the site's disk limit (SPEC.md 24.2). */
function rootDiskProblem(
	host: ProviderHost,
	props: Record<string, string>,
): string | null {
	const extra = Object.keys(props).find((k) => !ROOT_KEYS.has(k));
	if (extra !== undefined) return `root disk sets ${extra}`;
	if (props.type !== "disk" || props.path !== "/" || props.pool !== host.pool) {
		return "root disk is not on the workspace pool";
	}
	for (const key of ["limits.read", "limits.write"]) {
		if (props[key] !== host.diskIoLimit) {
			return `root disk ${key} is ${props[key] ?? "not set"}, not the ${host.diskIoLimit} the site sets`;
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
	if (props["security.ipv6_filtering"] !== "true") return "eth0 has IPv6 filtering off";
	return null;
}

/**
 * The instance's own eth0, a bandwidth cap (SPEC.md section 19.4), replaces the profile's
 * whole, so the expanded checks cover its type, parent and filters. Its
 * limits must also be in the form and range the platform writes.
 */
function ownNicProblem(own: Record<string, string> | undefined): string | null {
	for (const key of ["limits.ingress", "limits.egress"]) {
		const value = own?.[key];
		if (value === undefined) continue;
		const mbit = /^(\d+)Mbit$/.exec(value)?.[1];
		if (mbit === undefined || !LimitNetworkMbit.safeParse(Number(mbit)).success) {
			return `eth0 sets ${key} to ${value}, which the platform never writes`;
		}
	}
	return null;
}

/**
 * eth0 must sit on the workspace bridge, which must be managed, have no
 * IPv6, and filter through exactly the workspace ACL with everything the
 * ACL does not allow dropped (SPEC.md 23.5).
 */
async function bridgeProblem(
	host: ProviderHost,
	inst: Instance,
	signal?: AbortSignal,
): Promise<string | null> {
	const bridge = inst.expanded_devices?.eth0?.parent ?? "";
	if (bridge !== host.network) {
		return `eth0's parent ${bridge} is not the workspace bridge ${host.network}`;
	}
	const net = await host.client.get(`/1.0/networks/${enc(bridge)}`, Network, signal);
	const config = net.config ?? {};
	if (net.type !== "bridge" || net.managed !== true) {
		return `eth0's parent ${bridge} is not a managed bridge`;
	}
	const acl = `${host.network}-acl`;
	const acls = config["security.acls"];
	if (!acls) return `bridge ${bridge} has no network ACL`;
	if (acls !== acl) return `bridge ${bridge} uses ACLs ${acls}, not only ${acl}`;
	for (const direction of ["ingress", "egress"]) {
		const action = config[`security.acls.default.${direction}.action`];
		if (action !== "drop") {
			return `bridge ${bridge} does not drop ${direction} traffic its ACL does not allow`;
		}
	}
	if (config["ipv6.address"] !== "none") return `bridge ${bridge} has IPv6 enabled`;
	return null;
}

/** Incus's size for an isolated map when the profile sets no `security.idmap.size`. */
const DEFAULT_ISOLATED_IDMAP_SIZE = 65536;

/**
 * The map an instance's next start will use. A rebuild leaves Incus only
 * `volatile.idmap.base`, from which it works the map out again at the next
 * start: uid and gid both from the base, over the isolated size. Empty when
 * neither the map nor a readable base and size is there.
 */
function nextIdmap(
	config: Record<string, string> | null | undefined,
	expanded: Record<string, string> | null | undefined,
): IdmapEntry[] {
	const next = parseIdmap(config?.["volatile.idmap.next"]);
	if (next.length > 0) return next;
	const base = Number(config?.["volatile.idmap.base"] ?? Number.NaN);
	const size = Number(expanded?.["security.idmap.size"] ?? DEFAULT_ISOLATED_IDMAP_SIZE);
	if (!Number.isSafeInteger(base) || base < 0) return [];
	if (!Number.isSafeInteger(size) || size <= 0) return [];
	// parseIdmap keeps only uid entries; an isolated map's gid range is the same host range.
	return [{ Isuid: true, Hostid: base, Nsid: 0, Maprange: size }];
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
	const own = nextIdmap(inst.config, inst.expanded_config);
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
			...nextIdmap(other.config, other.expanded_config),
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
