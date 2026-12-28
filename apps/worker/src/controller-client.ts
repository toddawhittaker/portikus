import type {
	AddedPackagesResponse,
	ControllerErrorCode,
	CreateInstanceRequest,
	CreateInstanceResponse,
	EgressApplyPolicy,
	GrowVolumesRequest,
	InstanceProcess,
	InstanceSignalRequest,
	InstanceSignalResponse,
	InstanceUsage,
	ListInstancesResponse,
	LogLevel,
	RebuildInstanceRequest,
	RebuildInstanceResponse,
	ReplaceHomeResponse,
	ResetDockerRequest,
	SeedBuildRequest,
	SetInstanceLimitsRequest,
	StartInstanceRequest,
	StartInstanceResponse,
	StopInstanceResponse,
} from "@portikus/contracts";
import {
	AddedPackagesResponse as AddedPackagesResponseSchema,
	CONTROLLER_BUDGET_HEADER,
	CONTROLLER_SHORT_BUDGET_MS,
	ControllerError,
	CreateInstanceResponse as CreateInstanceResponseSchema,
	EGRESS_HELPER_TIMEOUT_MS,
	EgressApplyStatus,
	GROW_BUDGET_MS,
	GrowVolumesResponse,
	HostSnapshot,
	INSTANCE_CREATE_BUDGET_MS,
	InstanceProcessesResponse,
	InstanceSignalResponse as InstanceSignalResponseSchema,
	InstanceUsageResponse,
	KeptVolumesResponse,
	ListInstancesResponse as ListInstancesResponseSchema,
	MAINTENANCE_BUDGET_MS,
	PROCESS_SIGNAL_BUDGET_MS,
	PROCESS_SIGNAL_REPLY_GRACE_MS,
	RebuildInstanceResponse as RebuildInstanceResponseSchema,
	ReplaceHomeResponse as ReplaceHomeResponseSchema,
	SeedBuildStatus,
	SeedInfo,
	StartInstanceResponse as StartInstanceResponseSchema,
	StopInstanceResponse as StopInstanceResponseSchema,
	startBudgetMs,
	stopBudgetMs,
} from "@portikus/contracts";

/** The controller's egress helper wait plus 15 s margin. */
export const EGRESS_BUDGET_MS = EGRESS_HELPER_TIMEOUT_MS + 15_000;

/** Error thrown by the controller client, carrying the error code. */
export class ControllerClientError extends Error {
	readonly code: ControllerErrorCode;
	constructor(code: ControllerErrorCode, message: string) {
		super(message);
		this.name = "ControllerClientError";
		this.code = code;
	}
}

/** The code of anything thrown by the controller client; anything else is OPERATION_FAILED. */
export function controllerErrorCode(e: unknown): ControllerErrorCode {
	return e instanceof ControllerClientError ? e.code : "OPERATION_FAILED";
}

/** Operations the worker needs from the workspace controller. */
export interface ControllerClient {
	create(req: CreateInstanceRequest): Promise<CreateInstanceResponse>;
	start(name: string, req: StartInstanceRequest): Promise<StartInstanceResponse>;
	stop(name: string, timeoutSeconds: number): Promise<StopInstanceResponse>;
	list(): Promise<ListInstancesResponse>;
	/** Relay the runtime log level to the controller (ADR 0012). */
	setLogLevel(level: LogLevel | null): Promise<void>;
	/** Replace the Docker volume of a stopped instance (SPEC.md §16.4, ADR 0021). */
	resetDocker(name: string, req: ResetDockerRequest): Promise<void>;
	/** Replace the root filesystem of a stopped instance (SPEC.md §17.2, ADR 0021). */
	rebuild(name: string, req: RebuildInstanceRequest): Promise<RebuildInstanceResponse>;
	/** One look at the host for the admin Health tab (SPEC.md §25.6). */
	hostSnapshot(budgetMs?: number): Promise<HostSnapshot>;
	/** Grow a workspace's home and Docker volumes; never shrinks (SPEC.md §20.1). */
	growVolumes(name: string, req: GrowVolumesRequest): Promise<GrowVolumesResponse>;
	/** CPU time and memory of every running instance (ADR 0032). */
	usage(budgetMs?: number): Promise<InstanceUsage[]>;
	/** Set a time-slice CPU allowance, or the full CPU limit with null (ADR 0032). */
	setCpuAllowance(name: string, allowance: string | null): Promise<void>;
	/** The heaviest processes of a running instance, short names only (ADR 0037). */
	processes(name: string, budgetMs?: number): Promise<InstanceProcess[]>;
	/** Stop or kill one process; the outcome is what the host saw (ADR 0087). */
	signalProcess(
		name: string,
		pid: number,
		req: InstanceSignalRequest,
	): Promise<InstanceSignalResponse>;
	/** Set or, with null, remove a workspace's own CPU, memory and process limits. */
	setLimits(name: string, req: SetInstanceLimitsRequest): Promise<void>;
	/** The packages the student added with apt; an empty list with no image when there is none yet. */
	addedPackages(name: string): Promise<AddedPackagesResponse>;
	/** Pre-change snapshots and kept homes. */
	keptVolumes(): Promise<KeptVolumesResponse>;
	/** Delete one `pre-*` snapshot of a workspace volume. */
	deleteSnapshot(volume: string, snapshot: string): Promise<void>;
	/** Delete one kept home. */
	deleteKeptHome(volume: string): Promise<void>;
	/** Swap the imported home in on a stopped instance; repeatable. */
	replaceHome(name: string): Promise<ReplaceHomeResponse>;
	/**
	 * Delete a stopped workspace with its volumes, their snapshots and its
	 * kept homes, for retention (SPEC.md 24.9); one already gone succeeds.
	 */
	deleteWorkspace(name: string): Promise<void>;
	/** Hand the expanded egress policy to the root helper and wait for it (ADR 0038). */
	applyEgressPolicy(policy: EgressApplyPolicy): Promise<EgressApplyStatus>;
	/** Start a Docker seed build; one at a time. */
	startSeedBuild(req: SeedBuildRequest): Promise<SeedBuildStatus>;
	/** A seed build's progress; NOT_FOUND when the controller forgot it. */
	seedBuild(id: string): Promise<SeedBuildStatus>;
	/** The seed the controller holds now, or null when it has none. */
	seed(): Promise<SeedInfo | null>;
}

/**
 * Controller client that talks to the real HTTP controller
 * (SPEC section 27; STACK section 9).
 */
export class HttpControllerClient implements ControllerClient {
	private readonly baseUrl: string;
	private readonly token: string;

	constructor(baseUrl: string, token: string) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.token = token;
	}

	async create(req: CreateInstanceRequest): Promise<CreateInstanceResponse> {
		const res = await this.request(
			"POST",
			"/instances",
			req,
			INSTANCE_CREATE_BUDGET_MS,
		);
		return CreateInstanceResponseSchema.parse(res);
	}

	async start(name: string, req: StartInstanceRequest): Promise<StartInstanceResponse> {
		const res = await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/start`,
			req,
			startBudgetMs(req.timeoutSeconds),
		);
		return StartInstanceResponseSchema.parse(res);
	}

	async stop(name: string, timeoutSeconds: number): Promise<StopInstanceResponse> {
		const res = await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/stop`,
			{ timeoutSeconds },
			stopBudgetMs(timeoutSeconds),
		);
		return StopInstanceResponseSchema.parse(res);
	}

	async list(): Promise<ListInstancesResponse> {
		const res = await this.request(
			"GET",
			"/instances",
			undefined,
			CONTROLLER_SHORT_BUDGET_MS,
		);
		return ListInstancesResponseSchema.parse(res);
	}

	async setLogLevel(level: LogLevel | null): Promise<void> {
		await this.request("PUT", "/log-level", { level }, CONTROLLER_SHORT_BUDGET_MS);
	}

	async resetDocker(name: string, req: ResetDockerRequest): Promise<void> {
		await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/reset-docker`,
			req,
			MAINTENANCE_BUDGET_MS,
		);
	}

	async rebuild(
		name: string,
		req: RebuildInstanceRequest,
	): Promise<RebuildInstanceResponse> {
		const res = await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/rebuild`,
			req,
			MAINTENANCE_BUDGET_MS,
		);
		return RebuildInstanceResponseSchema.parse(res);
	}

	private async request(
		method: string,
		path: string,
		body: unknown,
		budgetMs: number,
		graceMs = 0,
	): Promise<unknown> {
		const budget = new AbortController();
		// The controller is told `budgetMs`; the worker waits `graceMs` longer, so
		// the controller's own deadline passes first and its answer still arrives.
		const timer = setTimeout(() => budget.abort(), budgetMs + graceMs);
		try {
			let res: Response;
			try {
				res = await fetch(`${this.baseUrl}${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${this.token}`,
						[CONTROLLER_BUDGET_HEADER]: String(budgetMs),
						...(body !== undefined ? { "Content-Type": "application/json" } : {}),
					},
					body: body !== undefined ? JSON.stringify(body) : undefined,
					signal: budget.signal,
				});
			} catch {
				throw this.failure(budget.signal);
			}

			let json: unknown;
			try {
				json = await res.json();
			} catch {
				if (budget.signal.aborted) throw this.failure(budget.signal);
				json = null;
			}

			if (!res.ok) {
				const parsed = ControllerError.safeParse(json);
				if (parsed.success) {
					throw new ControllerClientError(parsed.data.code, parsed.data.message);
				}
				throw new ControllerClientError(
					"INCUS_UNAVAILABLE",
					`Controller returned ${res.status}`,
				);
			}

			return json;
		} finally {
			clearTimeout(timer);
		}
	}

	/** The error for a failed fetch: over budget, or unreachable. */
	private failure(budget: AbortSignal): ControllerClientError {
		return budget.aborted
			? new ControllerClientError("TIMEOUT", "Controller call ran over its time budget")
			: new ControllerClientError("INCUS_UNAVAILABLE", "Controller is unreachable");
	}

	async hostSnapshot(budgetMs = CONTROLLER_SHORT_BUDGET_MS): Promise<HostSnapshot> {
		return HostSnapshot.parse(await this.request("GET", "/host", undefined, budgetMs));
	}

	async growVolumes(
		name: string,
		req: GrowVolumesRequest,
	): Promise<GrowVolumesResponse> {
		const res = await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/volumes`,
			req,
			GROW_BUDGET_MS,
		);
		return GrowVolumesResponse.parse(res);
	}

	async usage(budgetMs = CONTROLLER_SHORT_BUDGET_MS): Promise<InstanceUsage[]> {
		const res = await this.request("GET", "/instances/usage", undefined, budgetMs);
		return InstanceUsageResponse.parse(res).instances;
	}

	async setCpuAllowance(name: string, allowance: string | null): Promise<void> {
		await this.request(
			"PUT",
			`/instances/${encodeURIComponent(name)}/cpu-allowance`,
			{ allowance },
			CONTROLLER_SHORT_BUDGET_MS,
		);
	}

	async processes(
		name: string,
		budgetMs = CONTROLLER_SHORT_BUDGET_MS,
	): Promise<InstanceProcess[]> {
		const res = await this.request(
			"GET",
			`/instances/${encodeURIComponent(name)}/processes`,
			undefined,
			budgetMs,
		);
		return InstanceProcessesResponse.parse(res).processes;
	}

	async signalProcess(
		name: string,
		pid: number,
		req: InstanceSignalRequest,
	): Promise<InstanceSignalResponse> {
		const res = await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/processes/${pid}/signal`,
			req,
			PROCESS_SIGNAL_BUDGET_MS,
			PROCESS_SIGNAL_REPLY_GRACE_MS,
		);
		return InstanceSignalResponseSchema.parse(res);
	}

	async setLimits(name: string, req: SetInstanceLimitsRequest): Promise<void> {
		await this.request(
			"PUT",
			`/instances/${encodeURIComponent(name)}/limits`,
			req,
			CONTROLLER_SHORT_BUDGET_MS,
		);
	}

	async addedPackages(name: string): Promise<AddedPackagesResponse> {
		const res = await this.request(
			"GET",
			`/instances/${encodeURIComponent(name)}/added-packages`,
			undefined,
			CONTROLLER_SHORT_BUDGET_MS,
		);
		return AddedPackagesResponseSchema.parse(res);
	}

	async keptVolumes(): Promise<KeptVolumesResponse> {
		const res = await this.request(
			"GET",
			"/volumes/kept",
			undefined,
			CONTROLLER_SHORT_BUDGET_MS,
		);
		return KeptVolumesResponse.parse(res);
	}

	async deleteSnapshot(volume: string, snapshot: string): Promise<void> {
		await this.request(
			"DELETE",
			`/volumes/${encodeURIComponent(volume)}/snapshots/${encodeURIComponent(snapshot)}`,
			undefined,
			MAINTENANCE_BUDGET_MS,
		);
	}

	async deleteKeptHome(volume: string): Promise<void> {
		await this.request(
			"DELETE",
			`/volumes/${encodeURIComponent(volume)}`,
			undefined,
			MAINTENANCE_BUDGET_MS,
		);
	}

	async replaceHome(name: string): Promise<ReplaceHomeResponse> {
		const res = await this.request(
			"POST",
			`/instances/${encodeURIComponent(name)}/replace-home`,
			undefined,
			MAINTENANCE_BUDGET_MS,
		);
		return ReplaceHomeResponseSchema.parse(res);
	}

	async deleteWorkspace(name: string): Promise<void> {
		await this.request(
			"DELETE",
			`/instances/${encodeURIComponent(name)}`,
			undefined,
			MAINTENANCE_BUDGET_MS,
		);
	}

	async applyEgressPolicy(policy: EgressApplyPolicy): Promise<EgressApplyStatus> {
		const res = await this.request("PUT", "/egress-policy", policy, EGRESS_BUDGET_MS);
		return EgressApplyStatus.parse(res);
	}

	async startSeedBuild(req: SeedBuildRequest): Promise<SeedBuildStatus> {
		const res = await this.request(
			"POST",
			"/docker-seed/builds",
			req,
			CONTROLLER_SHORT_BUDGET_MS,
		);
		return SeedBuildStatus.parse(res);
	}

	async seedBuild(id: string): Promise<SeedBuildStatus> {
		const res = await this.request(
			"GET",
			`/docker-seed/builds/${encodeURIComponent(id)}`,
			undefined,
			CONTROLLER_SHORT_BUDGET_MS,
		);
		return SeedBuildStatus.parse(res);
	}

	async seed(): Promise<SeedInfo | null> {
		try {
			const res = await this.request(
				"GET",
				"/docker-seed",
				undefined,
				CONTROLLER_SHORT_BUDGET_MS,
			);
			return SeedInfo.parse(res);
		} catch (e) {
			if (e instanceof ControllerClientError && e.code === "NOT_FOUND") return null;
			throw e;
		}
	}
}
