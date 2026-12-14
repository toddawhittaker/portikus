import { describe, expect, test } from "vitest";
import {
	AccountImportRequest,
	AdminUsersQuery,
	AdminWorkspaceDetail,
	AdminWorkspaceSummary,
	AuditPage,
	AuditQuery,
	CreateInvitationRequest,
	EffectiveGuard,
	GuardConfig,
	HealthReport,
	incusMbit,
	isQuotaGrowOnly,
	MAX_QUOTA_GIB,
	STALE_AFTER_DAYS,
	sortRows,
	UpdateGuardRequest,
	UpdateLimitsRequest,
	UpdateQuotaRequest,
	WorkspaceLimits,
} from "./admin.js";
import { AdminUser } from "./settings.js";
import { ApiErrorCode, Workspace } from "./workspace.js";

const now = "2026-09-22T12:00:00.000Z";
const uuid = "00000000-0000-4000-8000-000000000001";

const workspace: Workspace = {
	id: uuid,
	ownerUserId: uuid,
	label: "alice",
	state: "running",
	desiredState: "running",
	incusInstanceName: "ws-alice",
	imageVersion: "abc",
	quotaConfig: { homeGiB: 25, dockerGiB: 20 },
	pendingOperation: null,
	errorCode: null,
	errorMessage: null,
	activeConnections: 1,
	lastActiveConnectionAt: now,
	shutdownDeadline: null,
	archivedAt: null,
	cpuThrottle: null,
	memoryFlag: null,
	idleStopAt: null,
	lastActivityAt: null,
	keepRunningUntil: null,
	keepRunningMaxHours: 12,
	stateVerified: true,
	networkThrottle: null,
	networkUpMbit: 10,
	networkDownMbit: 200,
	createdAt: now,
	updatedAt: now,
};

const event = {
	id: 7,
	at: now,
	actor: `user:${uuid}`,
	actorName: "Carol",
	action: "workspace.stop_requested",
	target: `workspace:${uuid}`,
	result: "success",
	metadata: { from: 25 },
	via: "session",
	apiKeyId: null,
};

const detail = {
	workspace,
	owner: {
		id: uuid,
		displayName: "Alice",
		email: "alice@example.edu",
		preferredUsername: "alice",
		disabledAt: null,
	},
	quotaApplied: { homeGiB: 25, dockerGiB: 20 },
	image: { label: "2026.09.9", fingerprint: "abc", current: true },
	agent: "answering",
	usage: {
		cpuPercent: 3,
		memory: { usedBytes: 1, totalBytes: 2 },
		disk: { usedBytes: 1, totalBytes: 2 },
	},
	storage: null,
	ports: [
		{ port: 5173, command: "node", previewReachability: "reachable", system: false },
	],
	previewSessions: [{ port: 5173, openedAt: now }],
	recentAudit: [event],
	capabilities: { rebuild: false, resetDocker: false },
	guardConfig: { idleStopMinutes: 0 },
	effectiveGuard: {
		cpuThresholdPercent: 80,
		memoryThresholdPercent: 90,
		windowMinutes: 30,
		throttleSharePercent: 25,
		idleStopMinutes: 0,
	},
	cpuThrottle: null,
	memoryFlag: null,
	limitsConfig: { cpu: 2 },
	limitsApplied: null,
};

const throttle = {
	at: now,
	averagePercent: 97.5,
	thresholdPercent: 80,
	windowMinutes: 30,
	sharePercent: 25,
	allowance: "100ms/100ms",
};

const flag = { at: now, averagePercent: 93.1, thresholdPercent: 90, windowMinutes: 30 };

describe("admin contracts", () => {
	test("the stale threshold is 30 days", () => {
		expect(STALE_AFTER_DAYS).toBe(30);
	});

	test("a workspace detail round-trips", () => {
		expect(AdminWorkspaceDetail.parse(detail)).toEqual(detail);
	});

	test("the detail refuses a command line or a process list", () => {
		const withCommandLine = {
			...detail,
			ports: [{ ...detail.ports[0], commandLine: "node --token=x" }],
		};
		expect(AdminWorkspaceDetail.safeParse(withCommandLine).success).toBe(false);
		const withProcesses = { ...detail, usage: { ...detail.usage, processes: [] } };
		expect(AdminWorkspaceDetail.safeParse(withProcesses).success).toBe(false);
	});

	test("an account row with markers and a workspace round-trips", () => {
		const user = {
			id: uuid,
			displayName: "Alice",
			email: "alice@example.edu",
			role: "administrator",
			providerRole: "student",
			grantedRole: "administrator",
			disabledAt: null,
			shutdownGraceSeconds: null,
			dexLocal: false,
			upstream: null,
			retentionHold: false,
			preferredUsername: "alice",
			issuer: "https://idp.example.edu",
			lastLoginAt: now,
			markers: {
				disabled: false,
				archived: false,
				duplicateEmail: true,
				stale: false,
				notSignedInYet: false,
				linked: false,
			},
			workspace: {
				id: uuid,
				label: "alice",
				state: "rebuilding",
				desiredState: "running",
				activeConnections: 0,
				lastActiveConnectionAt: null,
				quotaConfig: { homeGiB: 30, dockerGiB: 20 },
				quotaApplied: { homeGiB: 25, dockerGiB: 20 },
				image: {
					label: "abcdef123456",
					fingerprint: "abcdef123456789",
					current: false,
				},
				archivedAt: null,
				pendingOperation: null,
				cpuThrottle: null,
				memoryFlag: null,
				networkThrottle: null,
				networkUpMbit: 10,
				networkDownMbit: 200,
				usage: null,
			},
		};
		expect(AdminUser.parse(user)).toEqual(user);
	});

	test("a quota request is whole GiB, positive, and capped", () => {
		expect(UpdateQuotaRequest.parse({ homeGiB: 30, dockerGiB: 20 })).toEqual({
			homeGiB: 30,
			dockerGiB: 20,
		});
		expect(UpdateQuotaRequest.safeParse({ homeGiB: 0, dockerGiB: 20 }).success).toBe(
			false,
		);
		expect(
			UpdateQuotaRequest.safeParse({ homeGiB: MAX_QUOTA_GIB + 1, dockerGiB: 20 })
				.success,
		).toBe(false);
		expect(UpdateQuotaRequest.safeParse({ homeGiB: 1.5, dockerGiB: 20 }).success).toBe(
			false,
		);
		expect(
			UpdateQuotaRequest.safeParse({ homeGiB: 30, dockerGiB: 20, cpu: 2 }).success,
		).toBe(false);
	});

	test("storage can only grow", () => {
		const from = { homeGiB: 25, dockerGiB: 20 };
		expect(isQuotaGrowOnly(from, { homeGiB: 25, dockerGiB: 20 })).toBe(true);
		expect(isQuotaGrowOnly(from, { homeGiB: 30, dockerGiB: 20 })).toBe(true);
		expect(isQuotaGrowOnly(from, { homeGiB: 24, dockerGiB: 40 })).toBe(false);
		expect(isQuotaGrowOnly(from, { homeGiB: 40, dockerGiB: 19 })).toBe(false);
	});

	test("an audit query coerces the page cursor from the query string", () => {
		expect(AuditQuery.parse({ before: "120", action: "workspace." })).toEqual({
			before: 120,
			action: "workspace.",
		});
		expect(AuditQuery.safeParse({ workspace: "nope" }).success).toBe(false);
		expect(AuditQuery.safeParse({ before: "0" }).success).toBe(false);
	});

	test("an audit page round-trips", () => {
		const page = { events: [event], nextBefore: null };
		expect(AuditPage.parse(page)).toEqual(page);
	});

	test("an audit row may name its target, or say it has no name", () => {
		for (const targetName of ["Alice Student", null]) {
			const page = { events: [{ ...event, targetName }], nextBefore: null };
			expect(AuditPage.parse(page)).toEqual(page);
		}
	});

	test("a health report round-trips", () => {
		const report = {
			sampledAt: now,
			workerStale: false,
			packageUpdate: null,
			controller: { reachable: true, errorCode: null },
			host: {
				loadAverage: [0.5, 0.4, 0.3],
				cpuCount: 8,
				memory: { usedBytes: 1, totalBytes: 2 },
				pool: { usedBytes: 1, totalBytes: 2, metadataPercent: 40 },
				profileLimits: { cpu: "2", memory: "4GiB", processes: "2000" },
				image: { fingerprint: "abc", serial: "2026.09.9" },
			},
			shaping: {
				workspaces: { rateMbit: 100, usedMbit: 12.5 },
				tunnel: null,
			},
			workspacesByState: { running: 2, stopped: 1 },
			agents: { answering: 2, running: 2 },
			last24h: {
				startFailures: 0,
				stopFailures: 0,
				forcedStops: 0,
				provisionFailures: 0,
				controllerOutages: 0,
				signInFailures: 1,
				previewRefusals: 3,
			},
			guard: [
				{
					workspaceId: uuid,
					owner: { id: uuid, displayName: "Alice" },
					cpuThrottle: throttle,
					memoryFlag: null,
					networkThrottle: null,
				},
				{
					workspaceId: uuid,
					owner: { id: uuid, displayName: "Bob" },
					cpuThrottle: null,
					memoryFlag: flag,
					networkThrottle: null,
				},
				{
					workspaceId: uuid,
					owner: { id: uuid, displayName: "Carol" },
					cpuThrottle: null,
					memoryFlag: null,
					networkThrottle: {
						at: "2026-09-25T12:00:00.000Z",
						windowMinutes: 15,
						up: {
							at: "2026-09-25T12:10:00.000Z",
							windowMinutes: 10,
							averageMbit: 7.5,
							thresholdMbit: 5,
							rateMbit: 2,
						},
						down: null,
					},
				},
			],
		};
		expect(HealthReport.parse(report)).toEqual(report);
		// A report from before shaping was reported reads it as null.
		const { shaping: _shaping, ...older } = report;
		expect(HealthReport.parse(older).shaping).toBeNull();
		const { guard: _guard, ...withoutGuard } = report;
		expect(HealthReport.safeParse(withoutGuard).success).toBe(false);
		// The trend series moved to GET /admin/health/series.
		expect(HealthReport.parse({ ...report, series: [] })).not.toHaveProperty("series");
	});

	test("a health report with no sample has a null controller", () => {
		const report = {
			sampledAt: null,
			workerStale: true,
			packageUpdate: null,
			controller: null,
			host: null,
			shaping: null,
			workspacesByState: {},
			agents: { answering: 0, running: 0 },
			last24h: {
				startFailures: 0,
				stopFailures: 0,
				forcedStops: 0,
				provisionFailures: 0,
				controllerOutages: 0,
				signInFailures: 0,
				previewRefusals: 0,
			},
			guard: [],
		};
		expect(HealthReport.parse(report)).toEqual(report);
	});

	test("a throttled and flagged workspace detail round-trips with its guard", () => {
		const guarded = {
			...detail,
			workspace: {
				...workspace,
				cpuThrottle: {
					at: now,
					thresholdPercent: 80,
					windowMinutes: 30,
					sharePercent: 25,
					idleLiftMinutes: 5,
					idleLiftPercent: 10,
				},
			},
			guardConfig: { cpuThresholdPercent: 100, windowMinutes: 5 },
			cpuThrottle: throttle,
			memoryFlag: flag,
		};
		expect(AdminWorkspaceDetail.parse(guarded)).toEqual(guarded);
		const { effectiveGuard: _effective, ...missing } = detail;
		expect(AdminWorkspaceDetail.safeParse(missing).success).toBe(false);
	});

	test("the effective guard needs every value, each in range", () => {
		const full = detail.effectiveGuard;
		expect(EffectiveGuard.parse(full)).toEqual(full);
		expect(EffectiveGuard.safeParse({ ...full, windowMinutes: 4 }).success).toBe(false);
		const { throttleSharePercent: _share, ...missing } = full;
		expect(EffectiveGuard.safeParse(missing).success).toBe(false);
	});

	test("a guard override holds any of the five keys and nothing else", () => {
		expect(GuardConfig.parse({})).toEqual({});
		expect(GuardConfig.parse({ idleStopMinutes: 0 })).toEqual({ idleStopMinutes: 0 });
		expect(GuardConfig.safeParse({ idleStopMinutes: 5 }).success).toBe(false);
		expect(GuardConfig.safeParse({ processName: "xmrig" }).success).toBe(false);
	});

	test("a guard update sets or clears keys, in range, and must change something", () => {
		expect(
			UpdateGuardRequest.parse({ cpuThresholdPercent: 95, idleStopMinutes: null }),
		).toEqual({ cpuThresholdPercent: 95, idleStopMinutes: null });
		expect(UpdateGuardRequest.parse({ idleStopMinutes: 0 })).toEqual({
			idleStopMinutes: 0,
		});
		expect(UpdateGuardRequest.safeParse({}).success).toBe(false);
		expect(UpdateGuardRequest.safeParse({ extra: 1 }).success).toBe(false);
		const bad: Array<[string, unknown]> = [
			["cpuThresholdPercent", 0],
			["memoryThresholdPercent", 101],
			["windowMinutes", 241],
			["throttleSharePercent", 4],
			["idleStopMinutes", 9],
			["idleStopMinutes", 1441],
			["windowMinutes", 30.5],
		];
		for (const [key, value] of bad) {
			expect(UpdateGuardRequest.safeParse({ [key]: value }).success, key).toBe(false);
		}
	});

	test("an admin workspace row carries its throttle and memory flag", () => {
		const row = {
			id: uuid,
			label: "alice",
			state: "running",
			desiredState: "running",
			activeConnections: 0,
			lastActiveConnectionAt: null,
			quotaConfig: { homeGiB: 25, dockerGiB: 20 },
			quotaApplied: null,
			image: { label: null, fingerprint: null, current: null },
			archivedAt: null,
			pendingOperation: "rebuild",
			cpuThrottle: throttle,
			memoryFlag: flag,
			networkThrottle: null,
			networkUpMbit: 20,
			networkDownMbit: 20,
			usage: null,
		};
		expect(AdminWorkspaceSummary.parse(row)).toEqual(row);
		const window = {
			seconds: 300,
			short: false,
			cpuPercent: 25,
			downMbit: 8,
			upMbit: null,
		};
		const usage = {
			windows: { "1": null, "5": window, "15": { ...window, short: true } },
			storage: {
				rootBytes: 1,
				homeBytes: 2,
				dockerBytes: 3,
				recoveryBytes: 0,
				totalBytes: 6,
				observedAt: now,
			},
		};
		expect(AdminWorkspaceSummary.parse({ ...row, usage })).toEqual({ ...row, usage });
		expect(
			AdminWorkspaceSummary.safeParse({
				...row,
				usage: {
					...usage,
					windows: { ...usage.windows, "5": { ...window, cpuPercent: 101 } },
				},
			}).success,
		).toBe(false);
		expect(
			AdminWorkspaceSummary.safeParse({
				...row,
				cpuThrottle: { ...throttle, allowance: undefined },
			}).success,
		).toBe(false);
	});

	test("lifting or clearing nothing has its own error codes", () => {
		expect(ApiErrorCode.parse("NOT_THROTTLED")).toBe("NOT_THROTTLED");
		expect(ApiErrorCode.parse("NOT_FLAGGED")).toBe("NOT_FLAGGED");
	});

	test("archived workspaces have their own error code", () => {
		expect(ApiErrorCode.parse("WORKSPACE_ARCHIVED")).toBe("WORKSPACE_ARCHIVED");
		expect(Workspace.parse({ ...workspace, archivedAt: now }).archivedAt).toBe(now);
	});

	test("a limits update names all three keys, null for the profile, within bounds", () => {
		const ok = { cpu: 2, memoryMiB: 4096, processes: null };
		expect(UpdateLimitsRequest.parse(ok)).toEqual(ok);
		expect(UpdateLimitsRequest.safeParse({ cpu: 2 }).success).toBe(false);
		for (const bad of [
			{ ...ok, cpu: 0 },
			{ ...ok, cpu: 65 },
			{ ...ok, cpu: 1.5 },
			{ ...ok, memoryMiB: 511 },
			{ ...ok, memoryMiB: 262145 },
			{ ...ok, processes: 499 },
			{ ...ok, processes: 32769 },
			{ ...ok, disk: 1 },
		]) {
			expect(UpdateLimitsRequest.safeParse(bad).success).toBe(false);
		}
		expect(
			UpdateLimitsRequest.parse({ cpu: 64, memoryMiB: 262144, processes: 32768 }),
		).toBeTruthy();
	});

	test("stored limits hold only the four keys, each optional", () => {
		expect(WorkspaceLimits.parse({})).toEqual({});
		expect(WorkspaceLimits.parse({ processes: 500 })).toEqual({ processes: 500 });
		expect(WorkspaceLimits.parse({ networkUpMbit: 2, networkDownMbit: 20 })).toEqual({
			networkUpMbit: 2,
			networkDownMbit: 20,
		});
		expect(WorkspaceLimits.safeParse({ networkMbit: 20 }).success).toBe(false);
		expect(WorkspaceLimits.safeParse({ cpu: null }).success).toBe(false);
		expect(WorkspaceLimits.safeParse({ gpu: 1 }).success).toBe(false);
	});

	// SPEC.md 19.4: upload and download each 1 to 10,000 Mbit/s; absent keeps the stored cap.
	test("each network cap is whole Mbit/s from 1 to 10,000, null for the site's, or absent", () => {
		const none = { cpu: null, memoryMiB: null, processes: null };
		for (const key of ["networkUpMbit", "networkDownMbit"] as const) {
			for (const value of [1, 10000, null]) {
				expect(UpdateLimitsRequest.parse({ ...none, [key]: value })[key]).toBe(value);
			}
			expect(UpdateLimitsRequest.parse(none)[key]).toBeUndefined();
			for (const value of [0, 10001, 2.5, "20"]) {
				expect(UpdateLimitsRequest.safeParse({ ...none, [key]: value }).success).toBe(
					false,
				);
			}
		}
		expect(UpdateLimitsRequest.safeParse({ ...none, networkMbit: 20 }).success).toBe(
			false,
		);
	});

	test("an Incus NIC limit reads as Mbit/s only in the forms the profile uses", () => {
		expect(incusMbit("200Mbit")).toBe(200);
		expect(incusMbit("1Gbit")).toBe(1000);
		for (const other of ["0Mbit", "200mbit", "1.5Gbit", "25MB", "", null, undefined]) {
			expect(incusMbit(other)).toBeNull();
		}
	});

	test("re-provisioning a workspace not in error has its own error code", () => {
		expect(ApiErrorCode.parse("NOT_IN_ERROR")).toBe("NOT_IN_ERROR");
	});
});

describe("process snapshot (ADR 0037)", () => {
	const row = {
		pid: 42,
		uid: 1000,
		name: "node",
		startTicks: 9,
		cpuPercent: 12.5,
		residentBytes: 1024,
		protected: false,
	};

	test("a row holds a short name and nothing else from the workspace", async () => {
		const { InstanceProcess } = await import("./admin.js");
		expect(InstanceProcess.parse(row)).toEqual(row);
		expect(InstanceProcess.safeParse({ ...row, name: "x".repeat(16) }).success).toBe(
			false,
		);
		expect(InstanceProcess.safeParse({ ...row, name: "a\nb" }).success).toBe(false);
		expect(InstanceProcess.safeParse({ ...row, name: "a‮b" }).success).toBe(false);
		expect(
			InstanceProcess.safeParse({ ...row, commandLine: "node --secret" }).success,
		).toBe(false);
	});

	test("the snapshot allows the not-yet-taken state", async () => {
		const { AdminProcessSnapshot } = await import("./admin.js");
		const empty = { requestedAt: null, takenAt: null, processes: [], error: null };
		expect(AdminProcessSnapshot.parse(empty)).toEqual(empty);
	});
});

describe("AdminUsersQuery", () => {
	test("an empty query is allowed and means the whole list", () => {
		expect(AdminUsersQuery.parse({})).toEqual({});
	});

	test("numbers arrive as strings and become numbers", () => {
		expect(AdminUsersQuery.parse({ limit: "50", offset: "100" })).toEqual({
			limit: 50,
			offset: 100,
		});
	});

	test("unlinkedCourse is a 1 flag", () => {
		expect(AdminUsersQuery.parse({ unlinkedCourse: "1" })).toEqual({
			unlinkedCourse: "1",
		});
	});

	test("bad limits, roles, states and sorts are refused", () => {
		for (const bad of [
			{ limit: "0" },
			{ limit: "501" },
			{ offset: "-1" },
			{ role: "teacher" },
			{ state: "sleeping" },
			{ sort: "email" },
			{ dir: "up" },
			{ archived: "0" },
			{ unlinkedCourse: "true" },
			{ q: "x".repeat(201) },
		]) {
			expect(AdminUsersQuery.safeParse(bad).success).toBe(false);
		}
	});
});

test("sortRows keeps ties in order and puts blanks last either way", () => {
	const rows = [
		{ n: "a", v: 2 },
		{ n: "b", v: null },
		{ n: "c", v: 1 },
		{ n: "d", v: 2 },
	];
	const names = (direction: "ascending" | "descending") =>
		sortRows(rows, (row) => row.v, direction).map((row) => row.n);
	expect(names("ascending")).toEqual(["c", "a", "d", "b"]);
	expect(names("descending")).toEqual(["a", "d", "c", "b"]);
});

describe("sendEmail descriptions", () => {
	test("tell a model the field needs the site's account email on", () => {
		for (const schema of [CreateInvitationRequest, AccountImportRequest]) {
			expect(schema.shape.sendEmail.description).toMatch(
				/only when the site's account email is on; leave it out otherwise/,
			);
		}
	});
});
