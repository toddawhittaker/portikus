import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
	DEFAULT_INCUS_NETWORK,
	DEFAULT_WORKSPACE_DISK_IO_LIMIT,
} from "@portikus/config";
import { silentLogger } from "@portikus/observability";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeHostNetwork,
	fakeHostNetwork,
	idmapAt,
	isolatedInstance,
	PROFILE_DEVICES,
	TEST_MAC,
} from "./fake-incus-http.js";
import type { IncusClient } from "./incus.js";
import {
	HOST_MOUNTS,
	NIC_KEYS,
	PROFILE_LIMITS,
	REQUIRED_CONFIG,
	ROOT_KEYS,
	SECURITY_KEYS,
} from "./isolation-check.js";
import { IncusWorkspaceProvider } from "./provider.js";

// SPEC.md 24.4, 24.5 and 23.5: a workspace whose effective Incus settings
// differ from the production profile never starts, and the address the
// platform dials is the one the host leased, not the one the guest reports.

/** An in-memory Incus serving one workspace, recording every write and start. */
function fakeIncus(
	inst: ReturnType<typeof isolatedInstance>,
	host: FakeHostNetwork,
	reported: string[] = ["127.0.0.1"],
) {
	const state = { status: "Stopped" };
	const actions: string[] = [];
	const patches: unknown[] = [];
	const client = {
		project: "portikus",
		async get(path: string): Promise<unknown> {
			return client.request("GET", path);
		},
		async request(method: string, path: string, opts?: { body?: unknown }) {
			if (method === "GET" && path.endsWith("/state")) {
				const addresses = reported.map((address) => ({
					family: "inet",
					scope: "global",
					address,
				}));
				return { status: state.status, network: { eth0: { addresses } } };
			}
			if (method === "PUT" && path.endsWith("/state")) {
				const action = (opts?.body as { action?: string } | undefined)?.action ?? "";
				actions.push(action);
				state.status = action === "start" ? "Running" : "Stopped";
				return {};
			}
			if (method === "PATCH" && path.startsWith("/1.0/instances/")) {
				// Incus merges a PATCH's devices into the instance's own.
				const devices =
					(opts?.body as { devices?: typeof inst.devices } | undefined)?.devices ?? {};
				patches.push(devices);
				Object.assign(inst.devices, devices);
				Object.assign(inst.expanded_devices, devices);
			}
			if (method !== "GET") {
				actions.push(`${method} ${path}`);
				return {};
			}
			if (path.endsWith("/leases")) return host.leases;
			if (path.startsWith("/1.0/profiles/")) return host.profile;
			if (path.startsWith("/1.0/networks/")) return host.bridge;
			if (path.startsWith("/1.0/instances?")) return host.others;
			return inst;
		},
		async getWithEtag() {
			return { metadata: { status: state.status, config: {} }, etag: "e1" };
		},
		async putIfMatch(): Promise<void> {},
		async replaceFile(_name: string, path: string): Promise<void> {
			actions.push(`write ${path}`);
		},
		async pushFile(_name: string, path: string): Promise<void> {
			actions.push(`write ${path}`);
		},
		async exec() {
			return { status: 0, stdout: Buffer.alloc(0), tooLarge: false };
		},
	};
	return { client, actions, patches };
}

let agent: http.Server;
let agentPort: number;

beforeEach(async () => {
	agent = http.createServer((_req, res) => res.end('{"ok":true}'));
	await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
	agentPort = (agent.address() as AddressInfo).port;
});

afterEach(async () => {
	await new Promise((r) => agent.close(r));
});

function provider(client: unknown): IncusWorkspaceProvider {
	return new IncusWorkspaceProvider({
		client: client as IncusClient,
		pool: "mypool",
		profile: "workspace",
		imageAlias: "portikus",
		agentPort,
		logger: silentLogger(),
		agentInstructionsPath: "/nonexistent/instructions.md",
	});
}

const START = {
	timeoutSeconds: 2,
	agentToken: "secret-token",
	hostname: "my-label",
	previewHostSuffix: "preview.example.org",
	timezone: "Europe/London",
};

/** The home volume as the controller wrote it before volumes had a disk limit. */
const HOME_UNLIMITED = {
	type: "disk",
	pool: "mypool",
	source: "ws-test-home",
	path: "/home/student",
};

const HOME = { ...HOME_UNLIMITED, "limits.read": "50MB", "limits.write": "50MB" };

/**
 * A workspace with a 20 Mbit/s cap: its own eth0 is the profile's copied in
 * full, then `edit` applies (undefined removes a key).
 */
function cappedInstance(edit: Record<string, string | undefined>) {
	const eth0: Record<string, string> = {
		...PROFILE_DEVICES.eth0,
		"limits.ingress": "20Mbit",
		"limits.egress": "20Mbit",
	};
	for (const [key, value] of Object.entries(edit)) {
		if (value === undefined) delete eth0[key];
		else eth0[key] = value;
	}
	return isolatedInstance({ home: HOME, eth0 });
}

/** A production-profile workspace whose expanded settings are changed by `edit`. */
function drifted(edit: (inst: ReturnType<typeof isolatedInstance>) => void) {
	const inst = isolatedInstance({ home: HOME });
	edit(inst);
	return inst;
}

describe("the start refuses a workspace whose isolation drifted", () => {
	test("a production-profile workspace starts", async () => {
		const fake = fakeIncus(isolatedInstance({ home: HOME }), fakeHostNetwork());
		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
		expect(fake.actions).toContain("start");
	});

	// SPEC.md 25.2: a workspace made before the disk limit gets it on its
	// volumes at its next start, and the check then holds those volumes and
	// the root disk to the limit.
	test("a workspace made before the disk limit gets it on its home volume, then starts", async () => {
		const fake = fakeIncus(
			isolatedInstance({ home: HOME_UNLIMITED }),
			fakeHostNetwork(),
		);
		await provider(fake.client).start("ws-test", START);
		expect(fake.patches[0]).toEqual({ home: HOME });
		expect(fake.actions).toContain("start");
	});

	test("a home volume on another workspace's source is refused, not corrected", async () => {
		const fake = fakeIncus(
			isolatedInstance({ home: { ...HOME, source: "ws-other-home" } }),
			fakeHostNetwork(),
		);
		await expect(provider(fake.client).start("ws-test", START)).rejects.toThrow(
			"device home is not as the profile sets it",
		);
		expect(fake.patches).toEqual([]);
		expect(fake.actions).not.toContain("start");
	});

	const cases: Array<{
		what: string;
		inst?: ReturnType<typeof isolatedInstance>;
		host?: (net: FakeHostNetwork) => void;
		reason: string;
	}> = [
		{
			what: "a profile that made the container privileged",
			inst: drifted((i) => {
				i.expanded_config["security.privileged"] = "true";
			}),
			reason: "security.privileged is true",
		},
		{
			what: "a profile without the isolated ID map",
			inst: drifted((i) => {
				delete i.expanded_config["security.idmap.isolated"];
			}),
			reason: "security.idmap.isolated is not set",
		},
		{
			what: "a profile that leaves the guest API on",
			inst: drifted((i) => {
				delete i.expanded_config["security.guestapi"];
			}),
			reason: "security.guestapi is not set",
		},
		{
			what: "a security key the production profile does not set",
			inst: drifted((i) => {
				i.expanded_config["security.syscalls.intercept.mount"] = "true";
			}),
			reason: "security.syscalls.intercept.mount is set",
		},
		{
			what: "a profile that lets Incus start the workspace at boot, before this check",
			inst: drifted((i) => {
				delete i.expanded_config["boot.autostart"];
			}),
			reason: "boot.autostart is not false",
		},
		{
			what: "an instance that turns autostart on for itself",
			inst: drifted((i) => {
				i.config["boot.autostart"] = "true";
				i.expanded_config["boot.autostart"] = "true";
			}),
			reason: "boot.autostart is true, not false",
		},
		{
			what: "a raw LXC override",
			inst: drifted((i) => {
				i.expanded_config["raw.lxc"] = "lxc.apparmor.profile=unconfined";
			}),
			reason: "raw.lxc is set",
		},
		{
			what: "an instance-level security override, even one matching the profile",
			inst: drifted((i) => {
				i.config["security.nesting"] = "true";
			}),
			reason: "the instance sets security.nesting itself",
		},
		{
			what: "an unexpected device",
			inst: drifted((i) => {
				i.expanded_devices.hostroot = { type: "disk", source: "/", path: "/mnt/host" };
			}),
			reason: "device hostroot is not in the production profile",
		},
		{
			what: "a host mount made writable",
			inst: drifted((i) => {
				i.expanded_devices.agent = { ...PROFILE_DEVICES.agent, readonly: "false" };
			}),
			reason: "device agent is not as the profile sets it",
		},
		{
			what: "a home volume from another workspace",
			inst: drifted((i) => {
				i.expanded_devices.home = { ...HOME, source: "ws-other-home" };
			}),
			reason: "device home is not as the profile sets it",
		},
		{
			what: "eth0 with IPv4 filtering off",
			inst: drifted((i) => {
				i.expanded_devices.eth0 = {
					...PROFILE_DEVICES.eth0,
					"security.ipv4_filtering": "false",
				};
			}),
			reason: "eth0 has IPv4 filtering off",
		},
		{
			what: "eth0 with IPv6 filtering off",
			inst: drifted((i) => {
				i.expanded_devices.eth0 = {
					...PROFILE_DEVICES.eth0,
					"security.ipv6_filtering": "false",
				};
			}),
			reason: "eth0 has IPv6 filtering off",
		},
		{
			what: "eth0 with a fixed address",
			inst: drifted((i) => {
				i.expanded_devices.eth0 = {
					...PROFILE_DEVICES.eth0,
					"ipv4.address": "10.0.0.9",
				};
			}),
			reason: "eth0 sets ipv4.address",
		},
		{
			what: "a masked root disk",
			inst: drifted((i) => {
				delete i.expanded_devices.root;
			}),
			reason: "it has no root disk",
		},
		{
			what: "a root disk without the read limit",
			inst: drifted((i) => {
				const root = { ...PROFILE_DEVICES.root };
				delete root["limits.read"];
				i.expanded_devices.root = root;
			}),
			reason: "root disk limits.read is not set, not the 50MB the site sets",
		},
		{
			what: "a root disk with a raised write limit",
			inst: drifted((i) => {
				i.expanded_devices.root = { ...PROFILE_DEVICES.root, "limits.write": "500MB" };
			}),
			reason: "root disk limits.write is 500MB, not the 50MB the site sets",
		},
		{
			what: "a root disk with the read limit lifted to 0",
			inst: drifted((i) => {
				i.expanded_devices.root = { ...PROFILE_DEVICES.root, "limits.read": "0" };
			}),
			reason: "root disk limits.read is 0, not the 50MB the site sets",
		},
		{
			what: "IPv6 enabled on the bridge",
			host: (net) => {
				net.bridge.config["ipv6.address"] = "fd42::1/64";
			},
			reason: "has IPv6 enabled",
		},
		{
			what: "a bridge without the workspace ACL",
			host: (net) => {
				delete net.bridge.config["security.acls"];
			},
			reason: "has no network ACL",
		},
		{
			what: "eth0 on another managed bridge with IPv6 off and an ACL",
			inst: drifted((i) => {
				i.expanded_devices.eth0 = { ...PROFILE_DEVICES.eth0, parent: "otherbr" };
			}),
			reason: "eth0's parent otherbr is not the workspace bridge portikus-ws",
		},
		{
			what: "a bridge filtered by some other ACL",
			host: (net) => {
				net.bridge.config["security.acls"] = "allow-all";
			},
			reason: "uses ACLs allow-all, not only portikus-ws-acl",
		},
		{
			what: "a second ACL beside the workspace ACL",
			host: (net) => {
				net.bridge.config["security.acls"] = "portikus-ws-acl,allow-all";
			},
			reason: "not only portikus-ws-acl",
		},
		{
			what: "a bridge that lets unmatched ingress through",
			host: (net) => {
				net.bridge.config["security.acls.default.ingress.action"] = "allow";
			},
			reason: "does not drop ingress traffic",
		},
		{
			what: "a bridge with no default egress action",
			host: (net) => {
				delete net.bridge.config["security.acls.default.egress.action"];
			},
			reason: "does not drop egress traffic",
		},
		{
			what: "kernel modules loaded for the workspace by a profile",
			inst: drifted((i) => {
				i.expanded_config["linux.kernel_modules"] = "nf_tables";
			}),
			reason: "linux.kernel_modules is set",
		},
		{
			what: "kernel modules set on the instance",
			inst: drifted((i) => {
				i.config["linux.kernel_modules"] = "nf_tables";
				i.expanded_config["linux.kernel_modules"] = "nf_tables";
			}),
			reason: "the instance sets linux.kernel_modules itself",
		},
		{
			what: "an instance-level memory limit in a form the platform never writes",
			inst: drifted((i) => {
				i.config["limits.memory"] = "6GiB";
			}),
			reason:
				"the instance sets limits.memory to 6GiB, which the platform never writes",
		},
		{
			what: "an instance-level memory limit below the smallest the platform allows",
			inst: drifted((i) => {
				i.config["limits.memory"] = "100MiB";
				i.expanded_config["limits.memory"] = "100MiB";
			}),
			reason:
				"the instance sets limits.memory to 100MiB, which the platform never writes",
		},
		{
			what: "an instance-level process limit above the largest the platform allows",
			inst: drifted((i) => {
				i.config["limits.processes"] = "100000";
				i.expanded_config["limits.processes"] = "100000";
			}),
			reason:
				"the instance sets limits.processes to 100000, which the platform never writes",
		},
		{
			what: "an instance-level soft memory limit",
			inst: drifted((i) => {
				i.config["limits.memory.enforce"] = "soft";
			}),
			reason: "the instance sets limits.memory.enforce itself",
		},
		{
			what: "instance-level swap",
			inst: drifted((i) => {
				i.config["limits.memory.swap"] = "true";
			}),
			reason: "the instance sets limits.memory.swap itself",
		},
		{
			what: "an instance-level kernel resource limit",
			inst: drifted((i) => {
				i.config["limits.kernel.nofile"] = "1048576";
			}),
			reason: "the instance sets limits.kernel.nofile itself",
		},
		{
			what: "an instance memory limit that a second profile overrides",
			inst: drifted((i) => {
				i.config["limits.memory"] = "2048MiB";
				i.expanded_config["limits.memory"] = "64GiB";
			}),
			reason: "limits.memory is 64GiB, not the 2048MiB in effect",
		},
		{
			what: "a second profile raising the memory limit",
			inst: drifted((i) => {
				i.expanded_config["limits.memory"] = "64GiB";
			}),
			reason: "limits.memory is 64GiB, not the 6GiB in effect",
		},
		{
			what: "no process limit in effect",
			inst: drifted((i) => {
				delete i.expanded_config["limits.processes"];
			}),
			reason: "limits.processes is not set, not the 2000 in effect",
		},
		{
			what: "a profile that sets no memory limit",
			host: (net) => {
				delete net.profile.config["limits.memory"];
			},
			reason: "the limits.memory profile limit is not set",
		},
		{
			what: "an ID map that overlaps another workspace's",
			host: (net) => {
				net.others = [
					{
						name: "ws-other",
						status: "Stopped",
						config: { "volatile.idmap.next": idmapAt(1_000_000 + 65_535) },
					},
				];
			},
			reason: "its ID map overlaps instance ws-other's",
		},
		{
			what: "no next ID map and no base to work it out from",
			inst: drifted((i) => {
				delete i.config["volatile.idmap.next"];
			}),
			reason: "it has no ID map for its next start",
		},
		{
			what: "an unreadable ID map base",
			inst: drifted((i) => {
				delete i.config["volatile.idmap.next"];
				i.config["volatile.idmap.base"] = "lots";
			}),
			reason: "it has no ID map for its next start",
		},
		{
			what: "a map worked out from the base that overlaps another workspace's",
			inst: drifted((i) => {
				delete i.config["volatile.idmap.next"];
				i.config["volatile.idmap.base"] = "1000001";
			}),
			reason: "its ID map overlaps instance ws-other's",
		},
		{
			what: "a rebuilt workspace whose base map reaches this one only through its size",
			host: (net) => {
				net.others = [
					{
						name: "ws-big",
						status: "Stopped",
						config: { "volatile.idmap.base": "900000" },
						expanded_config: { "security.idmap.size": "200000" },
					},
				];
			},
			reason: "its ID map overlaps instance ws-big's",
		},
		{
			what: "an ID map overlapping a rebuilt workspace that has only a base",
			host: (net) => {
				net.others = [
					{
						name: "ws-rebuilt",
						status: "Stopped",
						config: { "volatile.idmap.base": "1065535" },
					},
				];
			},
			reason: "its ID map overlaps instance ws-rebuilt's",
		},
		{
			what: "no ID map for the next start",
			inst: drifted((i) => {
				i.config["volatile.idmap.next"] = "[]";
			}),
			reason: "it has no ID map for its next start",
		},
		{
			what: "a bandwidth cap's own eth0 without MAC filtering",
			inst: cappedInstance({ "security.mac_filtering": undefined }),
			reason: "eth0 has MAC filtering off",
		},
		{
			what: "a bandwidth cap's own eth0 without IPv4 filtering",
			inst: cappedInstance({ "security.ipv4_filtering": "false" }),
			reason: "eth0 has IPv4 filtering off",
		},
		{
			what: "a bandwidth cap's own eth0 without IPv6 filtering",
			inst: cappedInstance({ "security.ipv6_filtering": undefined }),
			reason: "eth0 has IPv6 filtering off",
		},
		{
			what: "a bandwidth cap's own eth0 on another bridge",
			inst: cappedInstance({ parent: "otherbr" }),
			reason: "eth0's parent otherbr is not the workspace bridge portikus-ws",
		},
		{
			what: "an own eth0 whose cap the platform never writes",
			inst: cappedInstance({ "limits.ingress": "1Gbit" }),
			reason: "eth0 sets limits.ingress to 1Gbit, which the platform never writes",
		},
		{
			what: "an own eth0 over the largest cap",
			inst: cappedInstance({ "limits.egress": "20000Mbit" }),
			reason: "eth0 sets limits.egress to 20000Mbit",
		},
	];

	test.each(cases)("$what is refused before start", async ({ inst, host, reason }) => {
		const net = fakeHostNetwork();
		host?.(net);
		const fake = fakeIncus(inst ?? isolatedInstance({ home: HOME }), net);

		await expect(provider(fake.client).start("ws-test", START)).rejects.toMatchObject({
			code: "OPERATION_FAILED",
			message: expect.stringContaining(reason),
		});
		// Refused, not corrected: nothing is written, attached or started.
		expect(fake.actions).toEqual([]);
	});

	// Incus drops volatile.idmap.next on a rebuild and works it out again from the base at the next start.
	test("a rebuilt workspace with only an ID map base starts", async () => {
		const inst = isolatedInstance({ home: HOME });
		delete inst.config["volatile.idmap.next"];
		inst.config["volatile.idmap.base"] = "1000000";
		const fake = fakeIncus(inst, fakeHostNetwork());
		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
	});

	// SPEC.md 20.1: an administrator's per-workspace limits are the instance's own keys.
	test("a workspace with an administrator's own memory and process limits starts", async () => {
		const inst = isolatedInstance(
			{ home: HOME },
			{ "limits.memory": "2048MiB", "limits.processes": "1000" },
		);
		const fake = fakeIncus(inst, fakeHostNetwork());
		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
	});

	// SPEC.md 19.4: a cap is the instance's own eth0, a full copy of the profile's with the limits changed.
	test("a workspace with a bandwidth cap's own eth0 starts", async () => {
		const fake = fakeIncus(cappedInstance({}), fakeHostNetwork());
		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
	});

	// SPEC.md 24.4: a cap written before the profile set IPv6 filtering is refused at start until the
	// worker applies the limits again, which copies the profile's eth0 afresh (migration 0092).
	test("a cap's own eth0 copied from an older profile is rewritten by a limits apply, then starts", async () => {
		const inst = cappedInstance({ "security.ipv6_filtering": undefined });
		const net = fakeHostNetwork();
		net.profile.devices = { eth0: { ...PROFILE_DEVICES.eth0 } };
		const fake = fakeIncus(inst, net);
		const client = {
			...fake.client,
			async getWithEtag() {
				const writable = {
					architecture: "x86_64",
					ephemeral: false,
					profiles: ["workspace"],
					stateful: false,
					description: "",
				};
				return { metadata: { ...writable, ...inst }, etag: "e1" };
			},
			async putIfMatch(_path: string, body: { devices: typeof inst.devices }) {
				inst.devices = body.devices;
				inst.expanded_devices = { ...PROFILE_DEVICES, ...body.devices };
			},
		};
		const ws = provider(client);
		await expect(ws.start("ws-test", START)).rejects.toThrow(
			"eth0 has IPv6 filtering off",
		);
		await ws.setLimits("ws-test", {
			cpu: null,
			memoryMiB: null,
			processes: null,
			networkUpMbit: 10,
			networkDownMbit: 20,
		});
		expect(inst.devices.eth0).toEqual({
			...PROFILE_DEVICES.eth0,
			"limits.ingress": "20Mbit",
			"limits.egress": "10Mbit",
		});
		await expect(ws.start("ws-test", START)).resolves.toEqual({ ipv4: "127.0.0.1" });
	});

	test("an instance-level CPU limit is allowed, since the worker writes CPU allowances", async () => {
		const inst = isolatedInstance({ home: HOME }, { "limits.cpu": "2" });
		const fake = fakeIncus(inst, fakeHostNetwork());
		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
	});
});

describe("the start takes the workspace address from the host", () => {
	test("an address added inside the guest does not change the recorded address", async () => {
		const net = fakeHostNetwork("127.0.0.1");
		// The student added another workspace's address to eth0, ahead of its own.
		const fake = fakeIncus(isolatedInstance(), net, ["10.200.0.7", "127.0.0.1"]);

		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
	});

	test("two leases for the workspace's MAC fail closed", async () => {
		const net = fakeHostNetwork("127.0.0.1");
		net.leases.push({ hwaddr: TEST_MAC, address: "10.200.0.7" });
		const fake = fakeIncus(isolatedInstance(), net);

		await expect(provider(fake.client).start("ws-test", START)).rejects.toMatchObject({
			code: "OPERATION_FAILED",
			message: expect.stringContaining("more than one DHCP lease"),
		});
		expect(fake.actions.at(-1)).toBe("stop");
	});

	test("no lease for the workspace's MAC fails closed at the deadline", async () => {
		const net = fakeHostNetwork("127.0.0.1");
		net.leases = [{ hwaddr: "00:16:3e:00:00:02", address: "127.0.0.1" }];
		const fake = fakeIncus(isolatedInstance(), net);

		await expect(
			provider(fake.client).start("ws-test", { ...START, timeoutSeconds: 1 }),
		).rejects.toMatchObject({
			code: "TIMEOUT",
			message: expect.stringContaining("no DHCP lease"),
		});
		expect(fake.actions.at(-1)).toBe("stop");
	});

	test("a static and a dynamic lease for the same address count as one", async () => {
		const net = fakeHostNetwork("127.0.0.1");
		net.leases.push({ hwaddr: TEST_MAC, address: "127.0.0.1", type: "static" });
		const fake = fakeIncus(isolatedInstance(), net);

		await expect(provider(fake.client).start("ws-test", START)).resolves.toEqual({
			ipv4: "127.0.0.1",
		});
	});
});

const ANSIBLE = join(import.meta.dirname, "../../../infra/ansible");

/**
 * The Ansible profile template as config keys and devices. It is two
 * levels of quoted `key: value` lines, so a line reader is enough.
 */
function profileTemplate(): {
	config: Record<string, string>;
	devices: Record<string, Record<string, string>>;
} {
	const text = readFileSync(
		join(
			ANSIBLE,
			"roles/portikus_workspace_profile/templates/workspace-profile.yaml.j2",
		),
		"utf8",
	).replace(/\{#[\s\S]*?#\}/g, "");
	const config: Record<string, string> = {};
	const devices: Record<string, Record<string, string>> = {};
	let section = "";
	let device: Record<string, string> = {};
	for (const line of text.split("\n")) {
		if (line.trim() === "" || line.trim().startsWith("#")) continue;
		const match = /^( *)([^:]+):\s*(.*)$/.exec(line);
		if (!match) throw new Error(`unreadable template line: ${line}`);
		const [, indent, key, raw] = match as unknown as [string, string, string, string];
		const value = raw.replace(/^"(.*)"$/, "$1");
		if (indent.length === 0) section = key;
		else if (section === "config" && indent.length === 2) config[key] = value;
		else if (section === "devices" && indent.length === 2) {
			device = {};
			devices[key] = device;
		} else if (section === "devices" && indent.length === 4) device[key] = value;
		else throw new Error(`unexpected template line: ${line}`);
	}
	return { config, devices };
}

/** A plain variable from site.yml's vars. */
function siteVar(name: string): string {
	const site = readFileSync(join(ANSIBLE, "site.yml"), "utf8");
	const value = new RegExp(`^\\s*${name}: "?([^"\\s]+)"?$`, "m").exec(site)?.[1];
	if (value === undefined) throw new Error(`site.yml has no ${name}`);
	return value;
}

// The check's constants copy the profile Ansible installs; this fails when the two drift apart.
describe("the start check matches the installed profile template", () => {
	const template = profileTemplate();

	test("the security keys and their values are the same", () => {
		const keys = Object.entries(template.config).filter(([k]) =>
			k.startsWith("security."),
		);
		expect(Object.fromEntries(keys)).toEqual(
			Object.fromEntries(Object.entries(SECURITY_KEYS).map(([k, v]) => [k, v.value])),
		);
	});

	test("the template sets every key the check requires, with the required value", () => {
		for (const [key, value] of Object.entries(REQUIRED_CONFIG)) {
			expect(template.config[key]).toBe(value);
		}
	});

	test("the template sets every limit the check pins to the profile", () => {
		for (const key of PROFILE_LIMITS) expect(template.config[key]).toBeTruthy();
	});

	test("the devices are the same set", () => {
		expect(Object.keys(template.devices).sort()).toEqual(
			["eth0", "root", ...Object.keys(HOST_MOUNTS)].sort(),
		);
	});

	test("eth0 carries exactly the allowed NIC keys, on the configured bridge", () => {
		const eth0 = template.devices.eth0 ?? {};
		expect(new Set(Object.keys(eth0))).toEqual(NIC_KEYS);
		expect(eth0.parent).toBe("{{ incus_network_name }}");
		expect(siteVar("incus_network_name")).toBe(DEFAULT_INCUS_NETWORK);
	});

	test("the root disk sets only the allowed keys", () => {
		expect(new Set(Object.keys(template.devices.root ?? {}))).toEqual(ROOT_KEYS);
	});

	test("the root disk and the controller's volumes take the same site disk limit", () => {
		const root = template.devices.root ?? {};
		expect(root["limits.read"]).toBe("{{ workspace_disk_io_limit }}");
		expect(root["limits.write"]).toBe("{{ workspace_disk_io_limit }}");
		const env = readFileSync(
			join(ANSIBLE, "roles/portikus/templates/controller.env.j2"),
			"utf8",
		);
		expect(env).toContain("WORKSPACE_DISK_IO_LIMIT={{ workspace_disk_io_limit }}");
		expect(siteVar("workspace_disk_io_limit")).toBe(DEFAULT_WORKSPACE_DISK_IO_LIMIT);
	});

	test("the host mounts are the same, with site.yml's coding-agents folder", () => {
		const codingAgents = siteVar("portikus_coding_agents_dir");
		for (const [name, props] of Object.entries(HOST_MOUNTS)) {
			const fromTemplate = Object.fromEntries(
				Object.entries(template.devices[name] ?? {}).map(([k, v]) => [
					k,
					v.replace("{{ portikus_coding_agents_dir }}", codingAgents),
				]),
			);
			expect(fromTemplate).toEqual(props);
		}
	});
});
