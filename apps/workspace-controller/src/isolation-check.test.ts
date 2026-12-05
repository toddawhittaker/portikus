import http from "node:http";
import type { AddressInfo } from "node:net";
import { silentLogger } from "@portikus/observability";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { IncusClient } from "./incus.js";
import {
	type FakeHostNetwork,
	fakeHostNetwork,
	idmapAt,
	isolatedInstance,
	PROFILE_DEVICES,
	TEST_MAC,
} from "./incus-test-http.js";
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
			if (method !== "GET") {
				actions.push(`${method} ${path}`);
				return {};
			}
			if (path.endsWith("/leases")) return host.leases;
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
	return { client, actions };
}

let agent: http.Server;
let agentPort: number;

beforeEach(async () => {
	agent = http.createServer((_req, res) => res.end("ok"));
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

const HOME = {
	type: "disk",
	pool: "mypool",
	source: "ws-test-home",
	path: "/home/student",
};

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
			what: "no ID map for the next start",
			inst: drifted((i) => {
				i.config["volatile.idmap.next"] = "[]";
			}),
			reason: "it has no ID map for its next start",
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
