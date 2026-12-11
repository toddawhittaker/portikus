// Starting an instance: devices, start files, network and agent readiness (SPEC.md §6.3).
import { setTimeout as sleep } from "node:timers/promises";
import {
	CpuAllowance,
	isSystemTimezone,
	type StartInstanceResponse,
	type WorkspaceDockerConfig,
} from "@portikus/contracts";
import { errorMessage } from "@portikus/observability";
import {
	seedClaudeUserSettings,
	writeAgentInstructions,
	writeClaudeManagedSettings,
	yieldExploreToStudent,
} from "./agent-instructions.js";
import { writeCodingAgentLinks } from "./coding-agent-links.js";
import { writeDockerConfig, writeGhcrHosts } from "./docker-config.js";
import { ensureDockerVolume } from "./docker-volume.js";
import { ensureVolume } from "./host.js";
import { IncusError } from "./incus.js";
import { Instance } from "./incus-shapes.js";
import { writeCpuAllowance } from "./instance-usage.js";
import { checkIsolation, checkVolume } from "./isolation-check.js";
import {
	dockerDevice,
	enc,
	forceStop,
	instanceStatus,
	type ProviderHost,
	recoveryDevice,
	validateName,
	volumeDevicesToUpdate,
} from "./provider-host.js";
import {
	prepareRecoveryMount,
	setHostname,
	setTimezone,
	waitForAddress,
	waitForAgent,
	withCaller,
	writeStartFiles,
} from "./start-setup.js";
import { bridgeOf, leasedIpv4, readLeases } from "./workspace-address.js";

/** A lowercase DNS label; anything else must never reach the container. */
const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** A lowercase DNS name, checked again here as defence in depth. */
const DNS_NAME_PATTERN =
	/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

export interface StartOptions {
	timeoutSeconds: number;
	agentToken: string;
	hostname: string;
	previewHostSuffix: string;
	timezone: string;
	dockerGiB?: number;
	recoveryGiB?: number;
	cpuAllowance?: string;
	docker?: WorkspaceDockerConfig;
}

export async function startInstance(
	host: ProviderHost,
	name: string,
	opts: StartOptions,
	caller?: AbortSignal,
): Promise<StartInstanceResponse> {
	validateStartRequest(name, opts);

	// The start keeps its own limit; the caller's deadline is added on top (ADR 0034).
	const own = AbortSignal.timeout(opts.timeoutSeconds * 1000);
	const signal = withCaller(caller, opts.timeoutSeconds * 1000);

	// A retry after a start that failed late finds the container running.
	// Every write below deletes then pushes, which is only safe while no
	// student process can put a named pipe back in between (SPEC.md §24).
	if ((await instanceStatus(host, name, signal)) === "Running") {
		await forceStop(host, name, opts.timeoutSeconds, signal);
		host.log.info({ instance: name }, "running instance stopped before a start");
	}

	await updateVolumeLimits(host, name, signal);
	await checkIsolation(host, name, signal);

	const dockerAdopted =
		opts.dockerGiB !== undefined &&
		(await ensureDockerDevice(host, name, opts.dockerGiB, signal));

	const ghcr = await writeOptionalStartFiles(host, name, opts.docker, signal);

	await writeStartFiles(
		host.client,
		name,
		{
			hostname: opts.hostname,
			timezone: opts.timezone,
			previewHostSuffix: opts.previewHostSuffix,
			agentToken: opts.agentToken,
		},
		signal,
	);

	const recovery =
		opts.recoveryGiB === undefined
			? { attached: false, adopted: false }
			: await ensureRecoveryDevice(host, name, opts.recoveryGiB, signal);
	const recoveryAttached = recovery.attached;

	await checkAttachedVolumes(
		host,
		name,
		{
			docker: dockerAdopted ? (opts.dockerGiB ?? null) : null,
			recovery: recovery.adopted ? (opts.recoveryGiB ?? null) : null,
		},
		signal,
	);

	// A throttle ends at a stop unless the worker says it is held; a held
	// one is set before the instance runs, so it never runs at full speed.
	if (
		opts.cpuAllowance !== undefined &&
		!CpuAllowance.safeParse(opts.cpuAllowance).success
	) {
		throw new IncusError("BAD_REQUEST", `invalid cpu allowance: ${opts.cpuAllowance}`);
	}
	const status = await writeCpuAllowance(host, name, opts.cpuAllowance ?? null, signal);

	// Once the start request is sent, Incus starts the instance whatever the
	// caller does, so the setup below runs to the end on its own limits: the
	// worker's sweep would mark a half-set-up workspace running (ADR 0034).
	signal.throwIfAborted();
	try {
		// Something may have started it since the check above.
		if (status !== "Running") await sendStart(host, name, opts.timeoutSeconds, own);
		const ipv4 = await setUpRunningInstance(
			host,
			name,
			opts,
			{ ghcr, recoveryAttached },
			own,
		);
		if (caller?.aborted) {
			host.log.info({ instance: name }, "start finished after the caller left");
		}
		return { ipv4 };
	} catch (err) {
		// A half-set-up instance must not stay running for the sweep to mark it running.
		await forceStopAfterFailedStart(host, name, opts.timeoutSeconds);
		throw err;
	}
}

/** Refuse a hostname, preview suffix or zone that must never reach the container. */
function validateStartRequest(name: string, opts: StartOptions): void {
	validateName(name);
	if (!HOSTNAME_PATTERN.test(opts.hostname) || opts.hostname.length > 40) {
		throw new IncusError("INVALID_NAME", `invalid hostname: ${opts.hostname}`);
	}
	if (
		!DNS_NAME_PATTERN.test(opts.previewHostSuffix) ||
		opts.previewHostSuffix.length > 253
	) {
		throw new IncusError(
			"INVALID_NAME",
			`invalid preview host suffix: ${opts.previewHostSuffix}`,
		);
	}
	// The zone name ends up in a path in a command inside the container, so
	// it has to be one of the names this build knows.
	if (!isSystemTimezone(opts.timezone)) {
		throw new IncusError("INVALID_NAME", `invalid timezone: ${opts.timezone}`);
	}
}

/**
 * Write the start files whose failure only costs a feature. Returns the
 * ghcr.io hosts choice from the Docker settings, or null when there are none.
 */
async function writeOptionalStartFiles(
	host: ProviderHost,
	name: string,
	docker: WorkspaceDockerConfig | undefined,
	signal: AbortSignal,
): Promise<boolean | null> {
	// Written before the start, so dockerd reads it; never fatal.
	let ghcr: boolean | null = null;
	if (docker !== undefined) {
		ghcr =
			(await optionalStep(
				host,
				name,
				signal,
				"could not write the Docker registry settings; starting without them",
				() =>
					writeDockerConfig(
						host.client,
						name,
						docker,
						{
							caPath: host.ghcrCaPath,
							cacheOffPath: host.cacheOffPath,
							log: host.log,
						},
						signal,
					),
			)) ?? null;
	}

	// Rewritten at every start, so an edit or deletion lasts one session.
	const written = await optionalStep(
		host,
		name,
		signal,
		"could not write the coding-agent instructions; starting without them",
		() => writeAgentInstructions(host.client, name, host.agentInstructionsPath, signal),
	);
	if (written === false) {
		host.log.warn(
			{ instance: name, path: host.agentInstructionsPath },
			"the coding-agent instructions template is missing; starting without them",
		);
	}

	// Repointed at every start, so a workspace on an older image moves to the shared tools.
	await optionalStep(
		host,
		name,
		signal,
		"could not link the shared coding agents; starting with the image's own",
		() => writeCodingAgentLinks(host.client, name, host.codingAgentsBinPath, signal),
	);

	// Rewritten at every start, so a deleted /etc/claude-code gets its settings back.
	const settingsWritten = await optionalStep(
		host,
		name,
		signal,
		"could not write Claude Code's managed settings; starting without them",
		() =>
			writeClaudeManagedSettings(
				host.client,
				name,
				host.claudeManagedSettingsPath,
				signal,
			),
	);
	if (settingsWritten === false) {
		host.log.warn(
			{ instance: name, path: host.claudeManagedSettingsPath },
			"Claude Code's managed settings template is missing; starting without them",
		);
	}
	return ghcr;
}

/** Ask Incus to start the instance; a failure is fine if it is running anyway. */
async function sendStart(
	host: ProviderHost,
	name: string,
	timeoutSeconds: number,
	signal: AbortSignal,
): Promise<void> {
	try {
		await host.client.request("PUT", `/1.0/instances/${enc(name)}/state`, {
			body: { action: "start" },
			signal,
			waitSeconds: timeoutSeconds,
		});
	} catch (err) {
		if ((await instanceStatus(host, name, signal).catch(() => null)) !== "Running") {
			throw err;
		}
	}
}

/** The setup that needs the instance running; returns its address once the agent answers. */
async function setUpRunningInstance(
	host: ProviderHost,
	name: string,
	opts: StartOptions,
	setup: { ghcr: boolean | null; recoveryAttached: boolean },
	signal: AbortSignal,
): Promise<string> {
	const deadline = Date.now() + opts.timeoutSeconds * 1000;
	// The guest's own report only says its network is up; the address the
	// platform dials comes from the host (SPEC.md 23.5).
	await waitForAddress(host.client, name, deadline, signal);
	const ipv4 = await waitForLease(host, name, deadline, signal);

	await setHostname(
		host.client,
		host.log,
		name,
		opts.hostname,
		opts.timeoutSeconds,
		signal,
	);

	await setTimezone(host.client, name, opts.timezone, opts.timeoutSeconds, signal);

	// After the start: a first start after create or copy runs the image's
	// /etc/hosts template, which would drop the line.
	const { ghcr } = setup;
	if (ghcr !== null) {
		await optionalStep(
			host,
			name,
			signal,
			"could not write the ghcr.io hosts line",
			() => writeGhcrHosts(host.client, name, ghcr, signal),
		);
	}

	if (setup.recoveryAttached) {
		await prepareRecoveryMount(
			host.client,
			host.log,
			name,
			opts.timeoutSeconds,
			signal,
		);
	}

	// Seeded once, while running, because only an exec reads the home folder safely.
	await optionalStep(
		host,
		name,
		signal,
		"could not seed Claude Code's starting model; starting without it",
		() => seedClaudeUserSettings(host.client, name, signal),
	);

	// A failure keeps the platform's Explore agent, the cheaper default.
	await optionalStep(
		host,
		name,
		signal,
		"could not check for the student's own Explore agent; keeping the platform's",
		() => yieldExploreToStudent(host.client, name, signal),
	);

	// The agent wait has its own 15 s, not the start's timeout.
	await waitForAgent(host.log, ipv4, host.agentPort, opts.agentToken);
	return ipv4;
}

/**
 * Poll the bridge's DHCP leases until exactly one IPv4 address is leased to
 * the instance's MAC. More than one fails at once: the host cannot say
 * which is the workspace's, so it dials neither.
 */
async function waitForLease(
	host: ProviderHost,
	name: string,
	deadline: number,
	signal: AbortSignal,
): Promise<string> {
	const inst = await host.client.get(`/1.0/instances/${enc(name)}`, Instance, signal);
	const bridge = bridgeOf(inst);
	if (bridge === undefined) {
		throw new IncusError("OPERATION_FAILED", `instance ${name} has no bridged eth0`);
	}
	for (;;) {
		const found = leasedIpv4(inst, await readLeases(host.client, bridge, signal));
		if (found === "ambiguous") {
			throw new IncusError(
				"OPERATION_FAILED",
				`instance ${name} holds more than one DHCP lease on ${bridge}; refusing to pick one`,
			);
		}
		if (found !== null) return found;
		if (Date.now() >= deadline || !(await pause(signal))) {
			throw new IncusError(
				"TIMEOUT",
				`instance ${name} has no DHCP lease on ${bridge} before the start deadline`,
			);
		}
	}
}

/** Wait half a second; false when the start's own limit ran out, a caller's abort rethrows. */
async function pause(signal: AbortSignal): Promise<boolean> {
	try {
		await sleep(500, undefined, { signal });
		return true;
	} catch (err) {
		if (
			signal.reason instanceof DOMException &&
			signal.reason.name === "TimeoutError"
		) {
			return false;
		}
		throw err;
	}
}

async function forceStopAfterFailedStart(
	host: ProviderHost,
	name: string,
	timeoutSeconds: number,
): Promise<void> {
	try {
		await forceStop(host, name, timeoutSeconds);
		host.log.info({ instance: name }, "instance stopped after a failed start");
	} catch (err) {
		host.log.warn(
			{ instance: name, err: errorMessage(err) },
			"could not stop the instance after a failed start",
		);
	}
}

/**
 * Run a start step whose failure only costs a feature: warn and go on.
 * An abort is not such a failure, so it ends the start (ADR 0034).
 */
async function optionalStep<T>(
	host: ProviderHost,
	name: string,
	signal: AbortSignal,
	message: string,
	step: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await step();
	} catch (err) {
		if (signal.aborted) throw err;
		const code = err instanceof IncusError ? err.code : undefined;
		host.log.warn({ instance: name, code, err: errorMessage(err) }, message);
		return undefined;
	}
}

/** Give the volumes the site's current disk limits before the check holds them to it. */
async function updateVolumeLimits(
	host: ProviderHost,
	name: string,
	signal: AbortSignal,
): Promise<void> {
	const inst = await host.client.get(`/1.0/instances/${enc(name)}`, Instance, signal);
	const devices = volumeDevicesToUpdate(host, name, inst.devices ?? {});
	if (Object.keys(devices).length === 0) return;
	// PATCH merges devices, so it replaces these and leaves the rest.
	await host.client.request("PATCH", `/1.0/instances/${enc(name)}`, {
		body: { devices },
		signal,
	});
	host.log.info(
		{ instance: name, devices: Object.keys(devices) },
		"volume disk limits updated",
	);
}

/**
 * Put back a Docker volume that a failed Reset Docker left off (ADR 0021).
 * Unlike recovery this is fatal: Docker without its volume would fill the
 * root filesystem. The only volume it creates is `<name>-docker`. Returns
 * true when it attached a volume that already existed.
 */
async function ensureDockerDevice(
	host: ProviderHost,
	name: string,
	sizeGiB: number,
	signal: AbortSignal,
): Promise<boolean> {
	const inst = await host.client.get(`/1.0/instances/${enc(name)}`, Instance, signal);
	if (inst.devices?.docker) {
		return false;
	}
	const existed = await ensureDockerVolume(host, name, sizeGiB, signal);
	// PATCH merges devices, so it adds this one and cannot drop another.
	await host.client.request("PATCH", `/1.0/instances/${enc(name)}`, {
		body: { devices: { docker: dockerDevice(host, name) } },
		signal,
	});
	host.log.info({ instance: name }, "docker volume re-attached");
	return existed;
}

/**
 * Give a workspace made before recovery volumes existed its recovery volume (ADR 0020).
 * Never fatal, so a new feature cannot lock a student out, and the only
 * volume it creates is `<name>-recovery`. Says whether the device is on,
 * and whether it was just attached to a volume that already existed.
 */
async function ensureRecoveryDevice(
	host: ProviderHost,
	name: string,
	sizeGiB: number,
	signal: AbortSignal,
): Promise<{ attached: boolean; adopted: boolean }> {
	try {
		const inst = await host.client.get(`/1.0/instances/${enc(name)}`, Instance, signal);
		if (inst.devices?.recovery) {
			return { attached: true, adopted: false };
		}
		const existed = await ensureVolume(
			host.client,
			host.pool,
			`${name}-recovery`,
			sizeGiB,
			{},
			signal,
		);
		// PATCH merges devices, so it adds this one and cannot drop another.
		await host.client.request("PATCH", `/1.0/instances/${enc(name)}`, {
			body: { devices: { recovery: recoveryDevice(host, name) } },
			signal,
		});
		host.log.info({ instance: name }, "recovery volume attached");
		return { attached: true, adopted: existed };
	} catch (err) {
		if (signal.aborted) throw err;
		host.log.warn(
			{ instance: name, err: errorMessage(err) },
			"could not attach the recovery volume; starting without it",
		);
		return { attached: false, adopted: false };
	}
}

/**
 * Refuse to start on a volume another instance or profile uses. The size is
 * checked only for a volume this start adopted just now: one attached
 * all along keeps working when the administrator lowers a quota, which
 * cannot shrink it (SPEC.md 24.9).
 */
async function checkAttachedVolumes(
	host: ProviderHost,
	name: string,
	adoptedGiB: { docker: number | null; recovery: number | null },
	signal: AbortSignal,
): Promise<void> {
	const inst = await host.client.get(`/1.0/instances/${enc(name)}`, Instance, signal);
	const volumes = [
		{ device: "home", gib: null, seeded: false },
		{ device: "docker", gib: adoptedGiB.docker, seeded: true },
		{ device: "recovery", gib: adoptedGiB.recovery, seeded: false },
	];
	for (const { device, gib, seeded } of volumes) {
		if (!inst.devices?.[device]) continue;
		await checkVolume(
			host,
			`${name}-${device}`,
			{ instance: name, gib, seeded },
			"started",
			signal,
		);
	}
}
