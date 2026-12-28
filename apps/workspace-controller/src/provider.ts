import { availableParallelism } from "node:os";
import {
	DEFAULT_INCUS_NETWORK,
	DEFAULT_WORKSPACE_DISK_IO_LIMIT,
} from "@portikus/config";
import {
	type AddedPackagesResponse,
	AGENT_RESTART_TIMEOUT_SECONDS,
	type CreateInstanceResponse,
	type GrowVolumesRequest,
	type GrowVolumesResponse,
	type HostSnapshot,
	INSTANCE_CREATE_WAIT_SECONDS,
	type InstanceProcess,
	type InstanceSignalRequest,
	type InstanceSignalResponse,
	type InstanceStatus,
	type InstanceUsage,
	type KeptVolumesResponse,
	POOL_FULL_PERCENT,
	poolFillPercent,
	type RebuildInstanceResponse,
	type ReplaceHomeResponse,
	type SeedInfo,
	type SetInstanceLimitsRequest,
	type StartInstanceResponse,
	type StopInstanceResponse,
	VOLUME_CREATE_TIMEOUT_MS,
	workspaceVolumeName,
} from "@portikus/contracts";
import { errorMessage, type Logger, silentLogger } from "@portikus/observability";
import {
	AGENT_INSTRUCTIONS_HOST_PATH,
	CLAUDE_MANAGED_SETTINGS_HOST_PATH,
} from "./agent-instructions.js";
import type { RunningAgent } from "./agent-restart.js";
import { CODING_AGENTS_HOST_BIN } from "./coding-agent-links.js";
import { CACHE_OFF_HOST_PATH, GHCR_CA_HOST_PATH } from "./docker-config.js";
import { ensureDockerVolume, readSeedInfo, seedBytesFor } from "./docker-volume.js";
import {
	ensureVolume,
	growVolumes,
	readHostSnapshot,
	readPoolUse,
	volumePath,
} from "./host.js";
import { type IncusClient, IncusError, isInstanceAlreadyExists } from "./incus.js";
import { ImageAlias, Instance, InstanceList } from "./incus-shapes.js";
import { type StartOptions, startInstance } from "./instance-start.js";
import {
	instanceProcesses,
	instanceUsage,
	readAddedPackages,
	setCpuAllowance,
	setInstanceLimits,
} from "./instance-usage.js";
import { checkVolume } from "./isolation-check.js";
import {
	deleteKeptHome,
	deletePreChangeSnapshot,
	listKeptVolumes,
	replaceHome,
} from "./kept-volumes.js";
import { signalInstanceProcess } from "./process-signal.js";
import { readUnitStartTime } from "./processes.js";
import {
	assertStopped,
	dockerDevice,
	enc,
	forceStop,
	homeDevice,
	instanceStatus,
	type ProviderHost,
	recoveryDevice,
	validateName,
	writableFields,
} from "./provider-host.js";
import {
	bridgeOf,
	type Lease,
	leasedIpv4,
	type NicOwner,
	readLeases,
} from "./workspace-address.js";
import { deleteWorkspace } from "./workspace-delete.js";

// jscpd:ignore-start -- the worker's client mirrors this interface across HTTP.
export interface WorkspaceProvider {
	/** The current Docker seed, or null when none is built. */
	seedInfo(signal?: AbortSignal): Promise<SeedInfo | null>;
	/** Stops early, making nothing more, once `signal` aborts (ADR 0034). */
	create(
		name: string,
		sizes: { homeGiB: number; dockerGiB: number; recoveryGiB: number },
		signal?: AbortSignal,
	): Promise<CreateInstanceResponse>;
	start(
		name: string,
		opts: StartOptions,
		signal?: AbortSignal,
	): Promise<StartInstanceResponse>;
	stop(
		name: string,
		opts: { timeoutSeconds: number },
		signal?: AbortSignal,
	): Promise<StopInstanceResponse>;
	list(signal?: AbortSignal): Promise<InstanceStatus[]>;
	healthy(): Promise<boolean>;
	/** Replace the Docker volume with a clean one; the instance must be stopped. */
	resetDocker(
		name: string,
		opts: { dockerGiB: number },
		signal?: AbortSignal,
	): Promise<void>;
	/** Replace the root filesystem from the current image; the instance must be stopped. */
	rebuild(
		name: string,
		opts: { resetDocker: boolean; dockerGiB: number },
		signal?: AbortSignal,
	): Promise<RebuildInstanceResponse>;
	/** One read-only look at the host for the admin Health tab (SPEC.md §25.6). */
	hostSnapshot(signal?: AbortSignal): Promise<HostSnapshot>;
	/** Grow the home and Docker volumes; a smaller size is refused (SPEC.md §20.1). */
	growVolumes(
		name: string,
		sizes: GrowVolumesRequest,
		signal?: AbortSignal,
	): Promise<GrowVolumesResponse>;
	/** CPU time and memory of every running instance, from Incus (ADR 0032). */
	usage(signal?: AbortSignal): Promise<InstanceUsage[]>;
	/** Throttle to a time slice or, with null, give the full CPU limit again (ADR 0032). */
	setCpuAllowance(
		name: string,
		allowance: string | null,
		signal?: AbortSignal,
	): Promise<void>;
	/** The heaviest processes of a running instance, short names only (ADR 0037). */
	processes(name: string, signal?: AbortSignal): Promise<InstanceProcess[]>;
	/**
	 * Stop or kill one process by PID and start ticks through Incus exec,
	 * judged from the host's /proc only (ADR 0087).
	 */
	signalProcess(
		name: string,
		pid: number,
		req: InstanceSignalRequest,
		signal?: AbortSignal,
	): Promise<InstanceSignalResponse>;
	/** Set or, with null, remove the instance's own CPU, memory and process limits. */
	setLimits(
		name: string,
		limits: SetInstanceLimitsRequest,
		signal?: AbortSignal,
	): Promise<void>;
	/** The packages the student added, from the apt hook's list in their home. */
	addedPackages(name: string, signal?: AbortSignal): Promise<AddedPackagesResponse>;
	/** Pre-change snapshots and homes kept by Replace home. */
	keptVolumes(signal?: AbortSignal): Promise<KeptVolumesResponse>;
	/** Delete one `pre-*` snapshot of a workspace volume. */
	deleteSnapshot(volume: string, snapshot: string, signal?: AbortSignal): Promise<void>;
	/** Delete one kept home that nothing uses. */
	deleteKeptHome(volume: string, signal?: AbortSignal): Promise<void>;
	/** Swap `<name>-home-import` in as the home and keep the old one; stopped only. */
	replaceHome(name: string, signal?: AbortSignal): Promise<ReplaceHomeResponse>;
	/** Delete a stopped workspace with all its volumes and kept homes; gone is success. */
	deleteWorkspace(name: string, signal?: AbortSignal): Promise<void>;
}
// jscpd:ignore-end

/** How long to wait for Incus to replace a root filesystem. */
const REBUILD_TIMEOUT_SECONDS = 600;

// The controller's own timeouts live in @portikus/contracts so the worker's budgets derive from them.
export { INSTANCE_CREATE_WAIT_SECONDS, VOLUME_CREATE_TIMEOUT_MS };

export class IncusWorkspaceProvider implements WorkspaceProvider {
	private readonly host: ProviderHost;

	constructor(opts: {
		client: IncusClient;
		pool: string;
		profile: string;
		/** The workspace bridge; tests leave it at the installed name. */
		network?: string;
		imageAlias: string;
		agentPort: number;
		/** Each volume's read and write limit; tests leave it at the default. */
		diskIoLimit?: string;
		logger?: Logger;
		/** Where the host's cgroup tree is mounted; tests point it elsewhere. */
		cgroupRoot?: string;
		/** Where the host's /proc is mounted; tests point it elsewhere. */
		procRoot?: string;
		/** CPUs on the host: the most a workspace sees, and the limit when none is set. */
		hostCpuCount?: number;
		/** The lvm role's status file; tests point it elsewhere. */
		thinPoolStatusPath?: string;
		/** The ghcr.io cache's CA on the host; tests point it elsewhere. */
		ghcrCaPath?: string;
		cacheOffPath?: string;
		/** The agent instructions template on the host; tests point it elsewhere. */
		agentInstructionsPath?: string;
		/** Claude Code's managed settings template on the host; tests point it elsewhere. */
		claudeManagedSettingsPath?: string;
		/** The shared coding-agent tools on the host; tests point it elsewhere. */
		codingAgentsBinPath?: string;
	}) {
		this.host = {
			client: opts.client,
			pool: opts.pool,
			profile: opts.profile,
			network: opts.network ?? DEFAULT_INCUS_NETWORK,
			imageAlias: opts.imageAlias,
			agentPort: opts.agentPort,
			diskIoLimit: opts.diskIoLimit ?? DEFAULT_WORKSPACE_DISK_IO_LIMIT,
			log: opts.logger ?? silentLogger(),
			cgroupRoot: opts.cgroupRoot ?? "/sys/fs/cgroup",
			procRoot: opts.procRoot ?? "/proc",
			hostCpuCount: opts.hostCpuCount ?? availableParallelism(),
			thinPoolStatusPath: opts.thinPoolStatusPath,
			ghcrCaPath: opts.ghcrCaPath ?? GHCR_CA_HOST_PATH,
			cacheOffPath: opts.cacheOffPath ?? CACHE_OFF_HOST_PATH,
			agentInstructionsPath: opts.agentInstructionsPath ?? AGENT_INSTRUCTIONS_HOST_PATH,
			claudeManagedSettingsPath:
				opts.claudeManagedSettingsPath ?? CLAUDE_MANAGED_SETTINGS_HOST_PATH,
			codingAgentsBinPath: opts.codingAgentsBinPath ?? CODING_AGENTS_HOST_BIN,
		};
	}

	async create(
		name: string,
		sizes: { homeGiB: number; dockerGiB: number; recoveryGiB: number },
		signal?: AbortSignal,
	): Promise<CreateInstanceResponse> {
		validateName(name);

		// Refuse before any volume is made; start, stop, rebuild and adopting an
		// instance that already exists are never refused.
		if (!(await this.instanceExists(name, signal))) {
			const use = await readPoolUse(
				this.host.client,
				this.host.pool,
				new Date(),
				this.host.thinPoolStatusPath,
				signal,
			);
			let fill = poolFillPercent(use);
			// A seeded Docker volume will fill the pool by up to the seed's size.
			if (fill < POOL_FULL_PERCENT) {
				const seedBytes = await seedBytesFor(this.host, name, signal);
				fill = poolFillPercent({ ...use, usedBytes: use.usedBytes + seedBytes });
			}
			if (fill >= POOL_FULL_PERCENT) {
				throw new IncusError(
					"POOL_FULL",
					`storage pool is ${Math.floor(fill)}% full; new workspaces are refused`,
				);
			}
		}

		// A volume that already exists is adopted only after it is checked.
		const volumes = [
			{
				volume: workspaceVolumeName(name, "home"),
				gib: sizes.homeGiB,
				seeded: false,
				existed: await ensureVolume(
					this.host.client,
					this.host.pool,
					workspaceVolumeName(name, "home"),
					sizes.homeGiB,
					{},
					signal,
				),
			},
			{
				volume: workspaceVolumeName(name, "docker"),
				gib: sizes.dockerGiB,
				seeded: true,
				existed: await ensureDockerVolume(this.host, name, sizes.dockerGiB, signal),
			},
			{
				volume: workspaceVolumeName(name, "recovery"),
				gib: sizes.recoveryGiB,
				seeded: false,
				existed: await ensureVolume(
					this.host.client,
					this.host.pool,
					workspaceVolumeName(name, "recovery"),
					sizes.recoveryGiB,
					{},
					signal,
				),
			},
		];
		for (const { volume, gib, seeded, existed } of volumes) {
			if (existed) {
				await checkVolume(
					this.host,
					volume,
					{ instance: name, gib, seeded },
					"provisioned",
					signal,
				);
			}
		}

		const imageFingerprint = await this.imageFingerprint(signal);
		const quota = { homeGiB: sizes.homeGiB, dockerGiB: sizes.dockerGiB };

		try {
			await this.host.client.request("POST", "/1.0/instances", {
				body: {
					name,
					source: { type: "image", alias: this.host.imageAlias },
					profiles: [this.host.profile],
					devices: {
						home: homeDevice(this.host, name),
						docker: dockerDevice(this.host, name),
						recovery: recoveryDevice(this.host, name),
					},
				},
				signal,
				waitSeconds: INSTANCE_CREATE_WAIT_SECONDS,
			});
		} catch (err) {
			if (isInstanceAlreadyExists(err, name)) {
				return { created: false, imageFingerprint, quota };
			}
			throw err;
		}

		return { created: true, imageFingerprint, quota };
	}

	private async instanceExists(name: string, signal?: AbortSignal): Promise<boolean> {
		try {
			await this.host.client.request("GET", `/1.0/instances/${enc(name)}`, { signal });
			return true;
		} catch (err) {
			if (err instanceof IncusError && err.code === "NOT_FOUND") return false;
			throw err;
		}
	}

	private async imageFingerprint(signal?: AbortSignal): Promise<string> {
		try {
			const alias = await this.host.client.get(
				`/1.0/images/aliases/${enc(this.host.imageAlias)}`,
				ImageAlias,
				signal,
			);
			return alias.target;
		} catch (err) {
			if (err instanceof IncusError && err.code === "NOT_FOUND") {
				throw new IncusError(
					"IMAGE_NOT_FOUND",
					`image alias ${this.host.imageAlias} not found`,
				);
			}
			throw err;
		}
	}

	async start(
		name: string,
		opts: StartOptions,
		caller?: AbortSignal,
	): Promise<StartInstanceResponse> {
		return startInstance(this.host, name, opts, caller);
	}

	async stop(
		name: string,
		opts: { timeoutSeconds: number },
		caller?: AbortSignal,
	): Promise<StopInstanceResponse> {
		validateName(name);

		// Stopping an already-stopped instance is a no-op, not a failure.
		// Mid-shutdown this read can fail with "Invalid PID -1";
		// the stop below then settles on the real state.
		const current = await instanceStatus(this.host, name, caller).catch(
			(err: unknown) => {
				if (err instanceof IncusError && err.code === "NOT_FOUND") throw err;
				if (caller?.aborted) throw err;
				return undefined;
			},
		);
		if (current === "Stopped") {
			return { forced: false };
		}

		// Once the graceful stop is sent, it runs through to the forced stop whatever the caller does:
		// a half-done stop would leave a SIGTERM-ignoring workspace running (ADR 0034).
		caller?.throwIfAborted();
		const ownLimit = (opts.timeoutSeconds + 5) * 1000;
		try {
			await this.host.client.request("PUT", `/1.0/instances/${enc(name)}/state`, {
				body: {
					action: "stop",
					timeout: opts.timeoutSeconds,
					force: false,
				},
				signal: AbortSignal.timeout(ownLimit),
				waitSeconds: opts.timeoutSeconds,
			});
			this.logIfCallerLeft(name, caller);
			return { forced: false };
		} catch (err) {
			this.host.log.warn(
				{ instance: name, err: errorMessage(err) },
				"graceful stop failed; forcing the stop",
			);
			await forceStop(this.host, name, opts.timeoutSeconds);
			this.logIfCallerLeft(name, caller);
			return { forced: true };
		}
	}

	private logIfCallerLeft(name: string, caller: AbortSignal | undefined): void {
		if (caller?.aborted) {
			this.host.log.info({ instance: name }, "stop finished after the caller left");
		}
	}

	async list(signal?: AbortSignal): Promise<InstanceStatus[]> {
		const instances = await this.host.client.get(
			"/1.0/instances?recursion=1",
			InstanceList,
			signal,
		);
		// Every workspace shares one bridge, so this is one leases read per list.
		// A bridge whose leases cannot be read gives its instances no address,
		// which fails closed for them and leaves the rest of the list intact.
		const leases = new Map<string, Lease[]>();
		for (const inst of instances) {
			const bridge = bridgeOf(inst);
			if (inst.status === "Running" && bridge && !leases.has(bridge)) {
				leases.set(bridge, await this.leasesOrNone(bridge, signal));
			}
		}

		return instances.map((inst) => {
			let status: "Running" | "Stopped" | "Other";
			if (inst.status === "Running") {
				status = "Running";
			} else if (inst.status === "Stopped") {
				status = "Stopped";
			} else {
				status = "Other";
			}
			return { name: inst.name, status, ipv4: this.hostAddress(inst, leases) };
		});
	}

	private async leasesOrNone(bridge: string, signal?: AbortSignal): Promise<Lease[]> {
		try {
			return await readLeases(this.host.client, bridge, signal);
		} catch (err) {
			if (signal?.aborted) throw err;
			this.host.log.warn(
				{ bridge, err: errorMessage(err) },
				"could not read the bridge's leases; listing its instances with no address",
			);
			return [];
		}
	}

	/** The address the host leased a running instance, never the one it reports (SPEC.md 23.5). */
	private hostAddress(
		inst: { name: string; status: string } & NicOwner,
		leases: Map<string, Lease[]>,
	): string | null {
		const bridge = bridgeOf(inst);
		if (inst.status !== "Running" || bridge === undefined) return null;
		const found = leasedIpv4(inst, leases.get(bridge) ?? []);
		if (found === "ambiguous") {
			this.host.log.warn(
				{ instance: inst.name },
				"instance holds more than one DHCP lease; reporting no address",
			);
			return null;
		}
		return found;
	}

	async healthy(): Promise<boolean> {
		return this.host.client.ping();
	}

	/**
	 * Replace the Docker volume with a clean one (SPEC.md 16.4, ADR 0021).
	 *
	 * Each step can be repeated, so a retry finishes a half-done reset: take
	 * the device off, delete the volume, make a new one, put the device back.
	 * The only volume this ever deletes is exactly `<name>-docker`.
	 */
	async resetDocker(
		name: string,
		opts: { dockerGiB: number },
		signal?: AbortSignal,
	): Promise<void> {
		validateName(name);
		const path = `/1.0/instances/${enc(name)}`;
		const dockerVolume = workspaceVolumeName(name, "docker");
		const { metadata: inst, etag } = await this.host.client.getWithEtag(
			path,
			Instance,
			signal,
		);
		assertStopped(name, inst.status);

		// The PUT below writes back what was read; if home is not in it, what
		// was read is not what we think it is, so touch nothing.
		const home = workspaceVolumeName(name, "home");
		if (inst.devices?.home?.source !== home) {
			throw new IncusError(
				"OPERATION_FAILED",
				`instance ${name} has no home device on ${home}; refusing to reset Docker`,
			);
		}

		const docker = inst.devices.docker;
		if (docker) {
			if (docker.source !== dockerVolume || docker.pool !== this.host.pool) {
				throw new IncusError(
					"OPERATION_FAILED",
					`instance ${name} has an unexpected docker device; refusing to reset Docker`,
				);
			}
			// PATCH cannot remove a device (Incus merges the map), so write the
			// rest back exactly as read, guarded by the ETag.
			const { docker: _removed, ...devices } = inst.devices;
			await this.host.client.putIfMatch(
				path,
				{ ...writableFields(inst), devices },
				etag,
				signal,
			);
		}

		try {
			await this.host.client.request(
				"DELETE",
				volumePath(this.host.pool, dockerVolume),
				{ signal },
			);
		} catch (err) {
			if (!(err instanceof IncusError && err.code === "NOT_FOUND")) {
				throw err;
			}
		}

		await ensureDockerVolume(this.host, name, opts.dockerGiB, signal);

		await this.host.client.request("PATCH", path, {
			body: { devices: { docker: dockerDevice(this.host, name) } },
			signal,
		});
		this.host.log.info({ instance: name }, "docker volume replaced");
	}

	/**
	 * Replace the root filesystem from the current image (SPEC.md 17.2,
	 * 22.3). Incus keeps the instance's own devices, so home, Docker and
	 * recovery stay attached.
	 */
	async rebuild(
		name: string,
		opts: { resetDocker: boolean; dockerGiB: number },
		signal?: AbortSignal,
	): Promise<RebuildInstanceResponse> {
		validateName(name);
		const inst = await this.host.client.get(
			`/1.0/instances/${enc(name)}`,
			Instance,
			signal,
		);
		assertStopped(name, inst.status);

		const imageFingerprint = await this.imageFingerprint(signal);

		if (opts.resetDocker) {
			await this.resetDocker(name, { dockerGiB: opts.dockerGiB }, signal);
		}

		await this.host.client.request("POST", `/1.0/instances/${enc(name)}/rebuild`, {
			body: { source: { type: "image", alias: this.host.imageAlias } },
			signal,
			waitSeconds: REBUILD_TIMEOUT_SECONDS,
		});
		this.host.log.info({ instance: name, imageFingerprint }, "instance rebuilt");

		return { imageFingerprint };
	}

	async setCpuAllowance(
		name: string,
		allowance: string | null,
		signal?: AbortSignal,
	): Promise<void> {
		return setCpuAllowance(this.host, name, allowance, signal);
	}

	/**
	 * One Incus listing for the resource guard (ADR 0032). Totals only: no
	 * process, command line or file name is read (SPEC.md 20.1).
	 */
	async usage(signal?: AbortSignal): Promise<InstanceUsage[]> {
		return instanceUsage(this.host, signal);
	}

	/**
	 * Read the instance's processes from the host's /proc and cgroup tree
	 * (ADR 0037). Nothing runs inside the instance and nothing is written.
	 */
	async processes(name: string, signal?: AbortSignal): Promise<InstanceProcess[]> {
		return instanceProcesses(this.host, name, signal);
	}

	async signalProcess(
		name: string,
		pid: number,
		req: InstanceSignalRequest,
		signal?: AbortSignal,
	): Promise<InstanceSignalResponse> {
		return signalInstanceProcess(this.host, name, pid, req, signal);
	}

	async seedInfo(signal?: AbortSignal): Promise<SeedInfo | null> {
		return readSeedInfo(this.host, signal);
	}

	async hostSnapshot(signal?: AbortSignal): Promise<HostSnapshot> {
		return readHostSnapshot(this.host.client, {
			pool: this.host.pool,
			profile: this.host.profile,
			imageAlias: this.host.imageAlias,
			thinPoolStatusPath: this.host.thinPoolStatusPath,
			signal,
		});
	}

	async growVolumes(
		name: string,
		sizes: GrowVolumesRequest,
		signal?: AbortSignal,
	): Promise<GrowVolumesResponse> {
		validateName(name);
		return growVolumes(this.host.client, this.host.pool, name, sizes, signal);
	}

	/**
	 * Set the instance's own limits, never the profile's; Incus applies them
	 * live to a running container. Null removes the key so the profile applies.
	 */
	async setLimits(
		name: string,
		limits: SetInstanceLimitsRequest,
		signal?: AbortSignal,
	): Promise<void> {
		return setInstanceLimits(this.host, name, limits, signal);
	}

	/**
	 * Read the apt hook's list from inside the running container, as the
	 * student, so a named pipe or link planted there blocks or leaks nothing
	 * outside it (SPEC.md §24). Anything but a regular file, or a read that
	 * fails, is no list.
	 */
	async addedPackages(
		name: string,
		signal?: AbortSignal,
	): Promise<AddedPackagesResponse> {
		return readAddedPackages(this.host, name, signal);
	}

	async keptVolumes(signal?: AbortSignal): Promise<KeptVolumesResponse> {
		return listKeptVolumes(this.host, signal);
	}

	async deleteSnapshot(
		volume: string,
		snapshot: string,
		signal?: AbortSignal,
	): Promise<void> {
		return deletePreChangeSnapshot(this.host, volume, snapshot, signal);
	}

	async deleteKeptHome(volume: string, signal?: AbortSignal): Promise<void> {
		return deleteKeptHome(this.host, volume, signal);
	}

	/**
	 * Swap an imported home in the way Reset Docker swaps Docker's: detach
	 * home, keep the old volume under a new name, rename the import, attach.
	 * Each step can be repeated, so a retry finishes a half-done swap.
	 */
	async replaceHome(name: string, signal?: AbortSignal): Promise<ReplaceHomeResponse> {
		return replaceHome(this.host, name, signal);
	}

	async deleteWorkspace(name: string, signal?: AbortSignal): Promise<void> {
		return deleteWorkspace(this.host, name, signal);
	}

	/**
	 * Each running instance with its image serial and when its agent started,
	 * both read on the host.
	 */
	async runningAgents(): Promise<RunningAgent[]> {
		const instances = await this.host.client.get(
			"/1.0/instances?recursion=1",
			InstanceList,
		);
		const agents: RunningAgent[] = [];
		for (const inst of instances) {
			if (inst.status !== "Running") continue;
			const scope =
				this.host.client.project === "default"
					? inst.name
					: `${this.host.client.project}_${inst.name}`;
			agents.push({
				name: inst.name,
				imageSerial: inst.config?.["image.serial"] ?? null,
				startedAt: await readUnitStartTime(
					this.host.procRoot,
					`${this.host.cgroupRoot}/lxc.payload.${scope}/system.slice/portikus-workspace-agent.service`,
				),
			});
		}
		return agents;
	}

	/** Restart the agent unit inside a running instance. */
	async restartAgent(name: string): Promise<void> {
		validateName(name);
		const { status } = await this.host.client.exec(
			name,
			["systemctl", "restart", "portikus-workspace-agent.service"],
			{ timeoutSeconds: AGENT_RESTART_TIMEOUT_SECONDS },
		);
		if (status !== null && status !== 0) {
			throw new IncusError("OPERATION_FAILED", `systemctl restart exited ${status}`);
		}
	}
}
