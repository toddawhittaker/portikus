// What the provider's parts share: the host they run against and small Incus instance helpers.
import { setTimeout as sleep } from "node:timers/promises";
import {
	InstanceName,
	type WorkspaceVolumeKind,
	workspaceVolumeName,
} from "@portikus/contracts";
import type { Logger } from "@portikus/observability";
import { checked, type IncusClient, IncusError } from "./incus.js";
import {
	type Instance,
	InstanceState,
	sameProps,
	WritableInstance,
} from "./incus-shapes.js";
import { RECOVERY_PATH } from "./start-setup.js";

/** The host and paths every part of the provider works against. */
export interface ProviderHost {
	client: IncusClient;
	pool: string;
	profile: string;
	/** The workspace bridge every eth0 must sit on; its ACL is `<network>-acl`. */
	network: string;
	imageAlias: string;
	agentPort: number;
	/** Incus `limits.read` and `limits.write` on each volume (SPEC.md 25.2). */
	diskIoLimit: string;
	log: Logger;
	cgroupRoot: string;
	procRoot: string;
	hostCpuCount: number;
	thinPoolStatusPath: string | undefined;
	ghcrCaPath: string;
	cacheOffPath: string;
	agentInstructionsPath: string;
	claudeManagedSettingsPath: string;
	codingAgentsBinPath: string;
}

/**
 * Refused because the instance is not stopped. The server answers 409, so
 * the worker knows to stop it first (ADR 0021).
 */
export class InstanceNotStoppedError extends IncusError {
	constructor(name: string, status: string) {
		super("OPERATION_FAILED", `instance ${name} is ${status}; stop it first`);
		this.name = "InstanceNotStoppedError";
	}
}

/**
 * An instance as read, reduced to what Incus accepts back in a PUT. A read
 * missing any of it is refused, since the PUT would wipe what is missing.
 */
export function writableFields(inst: Instance): WritableInstance {
	return checked(WritableInstance, {
		architecture: inst.architecture,
		config: inst.config,
		devices: inst.devices,
		ephemeral: inst.ephemeral,
		profiles: inst.profiles,
		stateful: inst.stateful,
		description: inst.description,
	});
}

export function assertStopped(name: string, status: string | undefined): void {
	if (status !== "Stopped") {
		throw new InstanceNotStoppedError(name, status ?? "in an unknown state");
	}
}

export function validateName(name: string): void {
	const result = InstanceName.safeParse(name);
	if (!result.success) {
		throw new IncusError("INVALID_NAME", `invalid instance name: ${name}`);
	}
}

export function enc(name: string): string {
	return encodeURIComponent(name);
}

function volumeDevice(
	host: ProviderHost,
	name: string,
	kind: WorkspaceVolumeKind,
	path: string,
): Record<string, string> {
	return {
		type: "disk",
		pool: host.pool,
		source: workspaceVolumeName(name, kind),
		path,
		"limits.read": host.diskIoLimit,
		"limits.write": host.diskIoLimit,
	};
}

export function homeDevice(host: ProviderHost, name: string): Record<string, string> {
	return volumeDevice(host, name, "home", "/home/student");
}

export function dockerDevice(host: ProviderHost, name: string): Record<string, string> {
	return volumeDevice(host, name, "docker", "/var/lib/docker");
}

export function recoveryDevice(
	host: ProviderHost,
	name: string,
): Record<string, string> {
	return volumeDevice(host, name, "recovery", RECOVERY_PATH);
}

export const VOLUME_DEVICES = {
	home: homeDevice,
	docker: dockerDevice,
	recovery: recoveryDevice,
};

function withoutLimits(props: Record<string, string>): Record<string, string> {
	const { "limits.read": _read, "limits.write": _write, ...rest } = props;
	return rest;
}

/**
 * The volume devices whose only difference from what the controller writes
 * is their disk limits: a workspace made before the limit, or before the
 * site changed it. Any other difference is drift the isolation check refuses.
 */
export function volumeDevicesToUpdate(
	host: ProviderHost,
	name: string,
	devices: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
	const update: Record<string, Record<string, string>> = {};
	for (const [kind, device] of Object.entries(VOLUME_DEVICES)) {
		const have = devices[kind];
		const want = device(host, name);
		if (
			have &&
			!sameProps(have, want) &&
			sameProps(withoutLimits(have), withoutLimits(want))
		) {
			update[kind] = want;
		}
	}
	return update;
}

export async function instanceStatus(
	host: Pick<ProviderHost, "client">,
	name: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const state = await host.client.get(
		`/1.0/instances/${enc(name)}/state`,
		InstanceState.optional(),
		signal,
	);
	return state?.status;
}

/**
 * Force-stop an instance within `timeoutSeconds` (plus a margin). An instance
 * already stopping makes Incus fail with "Invalid PID -1", so on an error the
 * instance's state decides, not the error.
 */
export async function forceStop(
	host: Pick<ProviderHost, "client">,
	name: string,
	timeoutSeconds: number,
	signal?: AbortSignal,
): Promise<void> {
	const own = AbortSignal.timeout((timeoutSeconds + 5) * 1000);
	try {
		await host.client.request("PUT", `/1.0/instances/${enc(name)}/state`, {
			body: { action: "stop", force: true, timeout: timeoutSeconds },
			signal: signal ? AbortSignal.any([signal, own]) : own,
			waitSeconds: timeoutSeconds,
		});
	} catch (err) {
		if (err instanceof IncusError && err.code === "NOT_FOUND") throw err;
		if (signal?.aborted) throw err;
		if (!(await settlesStopped(host, name, timeoutSeconds, signal))) throw err;
	}
}

/** Polls the state for up to `timeoutSeconds` (at most 10) and reports whether it reached Stopped. */
async function settlesStopped(
	host: Pick<ProviderHost, "client">,
	name: string,
	timeoutSeconds: number,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + Math.min(timeoutSeconds, 10) * 1000;
	for (;;) {
		signal?.throwIfAborted();
		if ((await instanceStatus(host, name, signal).catch(() => null)) === "Stopped") {
			return true;
		}
		if (Date.now() >= deadline) {
			return false;
		}
		await sleep(250, undefined, { signal });
	}
}
