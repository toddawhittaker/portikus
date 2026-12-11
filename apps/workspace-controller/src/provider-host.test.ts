import { silentLogger } from "@portikus/observability";
import { describe, expect, test } from "vitest";
import type { IncusClient } from "./incus.js";
import {
	dockerDevice,
	homeDevice,
	type ProviderHost,
	recoveryDevice,
	volumeDevicesToUpdate,
} from "./provider-host.js";

// SPEC.md 25.2 and 24.2: every volume a workspace writes to carries the
// site's disk limit, so one workspace cannot take the shared disk's
// throughput from its neighbours.

const host = {
	client: {} as IncusClient,
	pool: "mypool",
	diskIoLimit: "50MB",
	log: silentLogger(),
} as ProviderHost;

describe("the volume devices", () => {
	test.each([
		["home", homeDevice, "/home/student"],
		["docker", dockerDevice, "/var/lib/docker"],
		["recovery", recoveryDevice, "/var/lib/portikus/recovery"],
	])("%s carries the read and write limit", (kind, device, path) => {
		expect(device(host, "ws-a")).toEqual({
			type: "disk",
			pool: "mypool",
			source: `ws-a-${kind}`,
			path,
			"limits.read": "50MB",
			"limits.write": "50MB",
		});
	});
});

describe("the volume devices a start brings up to date", () => {
	const plain = (kind: string, path: string) => ({
		type: "disk",
		pool: "mypool",
		source: `ws-a-${kind}`,
		path,
	});

	test("a workspace made before the limit gets it on all three volumes", () => {
		const devices = {
			home: plain("home", "/home/student"),
			docker: plain("docker", "/var/lib/docker"),
			recovery: plain("recovery", "/var/lib/portikus/recovery"),
		};
		expect(volumeDevicesToUpdate(host, "ws-a", devices)).toEqual({
			home: homeDevice(host, "ws-a"),
			docker: dockerDevice(host, "ws-a"),
			recovery: recoveryDevice(host, "ws-a"),
		});
	});

	test("a changed site limit replaces the old one", () => {
		const devices = {
			home: {
				...plain("home", "/home/student"),
				"limits.read": "10MB",
				"limits.write": "10MB",
			},
		};
		expect(volumeDevicesToUpdate(host, "ws-a", devices)).toEqual({
			home: homeDevice(host, "ws-a"),
		});
	});

	test("volumes already as the site sets them, or missing, are left alone", () => {
		expect(
			volumeDevicesToUpdate(host, "ws-a", { home: homeDevice(host, "ws-a") }),
		).toEqual({});
		expect(volumeDevicesToUpdate(host, "ws-a", {})).toEqual({});
	});

	test("a volume that differs in more than its limits is left for the isolation check", () => {
		const devices = {
			home: { ...plain("home", "/home/student"), source: "ws-b-home" },
			docker: { ...plain("docker", "/var/lib/docker"), readonly: "true" },
			recovery: { ...recoveryDevice(host, "ws-a"), "limits.max": "1GB" },
		};
		expect(volumeDevicesToUpdate(host, "ws-a", devices)).toEqual({});
	});
});
