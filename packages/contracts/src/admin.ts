import { z } from "zod";
import { Role } from "./auth.js";
import { PortNumber } from "./listening.js";
import { USAGE_WINDOW_MINUTES, UsageWindow, VolumeUse } from "./usage-window.js";
import {
	CpuThrottle,
	GuardThresholdPercent,
	GuardWindowMinutes,
	IdleStopMinutes,
	KeepRunningMaxHours,
	LimitNetworkMbit,
	MemoryFlag,
	NetworkThrottle,
	PendingOperation,
	ThrottleSharePercent,
	Workspace,
	WorkspaceState,
} from "./workspace.js";

/** The shared workspace profile's limits, as Incus spells them. */
export const ProfileLimits = z.object({
	cpu: z.string().nullable(),
	memory: z.string().nullable(),
	processes: z.string().nullable(),
	/**
	 * The profile eth0's single limit from samples taken before upload and
	 * download had their own; read only when the two below are absent.
	 */
	network: z.string().nullish(),
	/** The profile eth0's `limits.egress` (upload), such as `10Mbit`. */
	networkUp: z.string().nullish(),
	/** The profile eth0's `limits.ingress` (download), such as `200Mbit`. */
	networkDown: z.string().nullish(),
});

/** The image an Incus alias points to. */
export const AliasImage = z.object({
	fingerprint: z.string().nullable(),
	serial: z.string().nullable(),
});

/** An account with no sign-in for this many days is marked stale. */
export const STALE_AFTER_DAYS = 30;

export type SortDirection = "ascending" | "descending";

/** A row's value in the sorted column; null when the row has none. */
export type SortKey = string | number | null;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * The rows ordered by one value. Ties keep their incoming order, and rows
 * with no value go last either way, so flipping never brings blanks to the top.
 */
export function sortRows<T>(
	rows: readonly T[],
	key: (row: T) => SortKey,
	direction: SortDirection,
): T[] {
	const sign = direction === "ascending" ? 1 : -1;
	return [...rows].sort((a, b) => {
		const left = key(a);
		const right = key(b);
		if (left === null || right === null) {
			if (left === right) return 0;
			return left === null ? 1 : -1;
		}
		const order =
			typeof left === "number" && typeof right === "number"
				? left - right
				: collator.compare(String(left), String(right));
		return sign * order;
	});
}

/** Accounts per page in the Users view (SPEC.md section 20.1). */
export const ADMIN_USERS_PAGE_SIZE = 50;

export const ACCOUNT_SORT_COLUMNS = [
	"account",
	"role",
	"workspace",
	"activity",
	"cpu",
	"network",
	"storage",
] as const;

/**
 * The query string of `GET /admin/users`. Without `limit` the whole list
 * comes back, for the person pickers and the older-image rebuild;
 * `pending` keeps only the accounts with an operation pending.
 */
export const AdminUsersQuery = z.object({
	q: z.string().max(200).optional(),
	role: Role.optional(),
	/** A workspace state, or "none" for accounts with no workspace. */
	state: z.union([WorkspaceState, z.literal("none")]).optional(),
	image: z.enum(["current", "older"]).optional(),
	archived: z.literal("1").optional(),
	sort: z.enum(ACCOUNT_SORT_COLUMNS).optional(),
	/** The usage columns' window in minutes; 5 when absent. */
	window: z.enum(USAGE_WINDOW_MINUTES).optional(),
	dir: z.enum(["ascending", "descending"]).optional(),
	limit: z.coerce.number().int().min(1).max(500).optional(),
	offset: z.coerce.number().int().min(0).optional(),
	pending: z.literal("1").optional(),
	/** Only course accounts with no link to an SSO account, for the link dialog. */
	unlinkedCourse: z.literal("1").optional(),
});
export type AdminUsersQuery = z.infer<typeof AdminUsersQuery>;

/** Largest home or Docker volume an administrator may set, in GiB. */
export const MAX_QUOTA_GIB = 1024;

/** Newest-first audit rows per page (SPEC.md §24.11). */
export const AUDIT_PAGE_SIZE = 50;

/** What a quota change that shrinks a volume is told. */
export const QUOTA_SHRINK_MESSAGE = "Storage can only be increased.";

const quotaGiB = z.number().int().positive().max(MAX_QUOTA_GIB);
const bytes = z.number().int().nonnegative();

/** Home and Docker volume sizes in GiB. */
export const QuotaConfig = z.object({ homeGiB: quotaGiB, dockerGiB: quotaGiB });
/**
 * The stored row also holds `recoveryGiB`, absent on rows written before it
 * existed. It is a type-only key: the schema stays two sizes so a request
 * cannot set it.
 */
export type QuotaConfig = z.infer<typeof QuotaConfig> & { recoveryGiB?: number };

/** Flags shown beside an account in the admin list. */
export const AdminAccountMarkers = z.object({
	disabled: z.boolean(),
	archived: z.boolean(),
	duplicateEmail: z.boolean(),
	stale: z.boolean(),
	/** Never signed in and not yet stale. */
	notSignedInYet: z.boolean(),
	/** A course account retired by a link to an SSO account. */
	linked: z.boolean(),
});
export type AdminAccountMarkers = z.infer<typeof AdminAccountMarkers>;

/** The guard values one workspace runs with, after its overrides (ADR 0032). */
export const EffectiveGuard = z.object({
	cpuThresholdPercent: GuardThresholdPercent,
	memoryThresholdPercent: GuardThresholdPercent,
	windowMinutes: GuardWindowMinutes,
	throttleSharePercent: ThrottleSharePercent,
	idleStopMinutes: IdleStopMinutes,
});
export type EffectiveGuard = z.infer<typeof EffectiveGuard>;

/** `workspaces.guard_config`: any key present overrides the platform value. */
export const GuardConfig = EffectiveGuard.extend({
	/** The cap on a student's "keep running until" hold, in hours. */
	keepRunningMaxHours: KeepRunningMaxHours,
})
	.partial()
	.strict();
export type GuardConfig = z.infer<typeof GuardConfig>;

/** Body of `PUT /admin/workspaces/:id/guard`: null removes that override. */
export const UpdateGuardRequest = z
	.object({
		cpuThresholdPercent: GuardThresholdPercent.nullable().optional(),
		memoryThresholdPercent: GuardThresholdPercent.nullable().optional(),
		windowMinutes: GuardWindowMinutes.nullable().optional(),
		throttleSharePercent: ThrottleSharePercent.nullable().optional(),
		idleStopMinutes: IdleStopMinutes.nullable().optional(),
		keepRunningMaxHours: KeepRunningMaxHours.nullable().optional(),
	})
	.strict()
	.refine((body) => Object.values(body).some((value) => value !== undefined), {
		message: "At least one setting must be given",
	});
export type UpdateGuardRequest = z.infer<typeof UpdateGuardRequest>;

/** One workspace's limit bounds, shared with the controller's SetInstanceLimitsRequest. */
export const LimitCpu = z.number().int().min(1).max(64);
export const LimitMemoryMiB = z.number().int().min(512).max(262144);
export const LimitProcesses = z.number().int().min(500).max(32768);

/**
 * Mbit/s from an Incus NIC limit such as `200Mbit` or `1Gbit`; null when
 * unset or in another form.
 */
export function incusMbit(value: string | null | undefined): number | null {
	const match = /^(\d+)(Mbit|Gbit)$/.exec(value ?? "");
	if (!match) return null;
	const n = Number(match[1]) * (match[2] === "Gbit" ? 1000 : 1);
	return n > 0 ? n : null;
}

/**
 * Body of `PUT /admin/workspaces/:id/limits`: the whole set, null where the
 * site's value applies. A missing network key keeps the stored one.
 */
export const UpdateLimitsRequest = z
	.object({
		cpu: LimitCpu.nullable(),
		memoryMiB: LimitMemoryMiB.nullable(),
		processes: LimitProcesses.nullable(),
		networkUpMbit: LimitNetworkMbit.nullable().optional(),
		networkDownMbit: LimitNetworkMbit.nullable().optional(),
	})
	.strict();
export type UpdateLimitsRequest = z.infer<typeof UpdateLimitsRequest>;

/**
 * `workspaces.limits_config` (a missing key uses the site's value) and
 * `limits_applied` (what the instance has; a missing key means none of its own).
 */
export const WorkspaceLimits = z
	.object({
		cpu: LimitCpu.optional(),
		memoryMiB: LimitMemoryMiB.optional(),
		processes: LimitProcesses.optional(),
		networkUpMbit: LimitNetworkMbit.optional(),
		networkDownMbit: LimitNetworkMbit.optional(),
	})
	.strict();
export type WorkspaceLimits = z.infer<typeof WorkspaceLimits>;

/** The readable image version of one instance, and whether it is current. */
export const AdminImageVersion = z.object({
	/** `image.serial`, or the first 12 characters of the fingerprint. */
	label: z.string().nullable(),
	fingerprint: z.string().nullable(),
	/** Null when no health sample says what the current image is. */
	current: z.boolean().nullable(),
});
export type AdminImageVersion = z.infer<typeof AdminImageVersion>;

/**
 * A workspace's CPU, network and storage use for the Users list (SPEC.md
 * section 20.1): each window's figures, null when it was not running, and its
 * thin-pool use, null when the host has not reported it.
 */
export const AdminWorkspaceUsage = z.object({
	windows: z.object({
		"1": UsageWindow.nullable(),
		"5": UsageWindow.nullable(),
		"15": UsageWindow.nullable(),
	}),
	storage: VolumeUse.extend({
		totalBytes: z.number().int().nonnegative(),
		observedAt: z.string().datetime(),
	}).nullable(),
});
export type AdminWorkspaceUsage = z.infer<typeof AdminWorkspaceUsage>;

/** One user's workspace, as a row of the admin list shows it (SPEC.md §20.1). */
export const AdminWorkspaceSummary = z.object({
	id: z.string().uuid(),
	label: z.string().min(1),
	/** A plain string so a state added later shows as its raw name. */
	state: z.string().min(1),
	desiredState: z.string().min(1),
	activeConnections: z.number().int().nonnegative(),
	lastActiveConnectionAt: z.string().datetime().nullable(),
	quotaConfig: QuotaConfig,
	/** The sizes the worker last applied; differs from quotaConfig while pending. */
	quotaApplied: QuotaConfig.nullable(),
	image: AdminImageVersion,
	archivedAt: z.string().datetime().nullable(),
	/** A rebuild or Reset Docker waiting or running, so the row can say so. */
	pendingOperation: PendingOperation.nullable(),
	/** The Throttled and High memory tags (ADR 0032). */
	cpuThrottle: CpuThrottle.nullable(),
	memoryFlag: MemoryFlag.nullable(),
	/** Set while the network guard has slowed the workspace (ADR 0089). */
	networkThrottle: NetworkThrottle.nullable(),
	/** The upload and download caps in Mbit/s in effect now, the throttle included; null when unknown. */
	networkUpMbit: z.number().positive().nullable(),
	networkDownMbit: z.number().positive().nullable(),
	/** Filled only by the Users list; null elsewhere. */
	usage: AdminWorkspaceUsage.nullable(),
});
export type AdminWorkspaceSummary = z.infer<typeof AdminWorkspaceSummary>;

/** Whether the rebuild and Reset Docker routes exist in this build. */
export const AdminCapabilities = z.object({
	rebuild: z.boolean(),
	resetDocker: z.boolean(),
});
export type AdminCapabilities = z.infer<typeof AdminCapabilities>;

const StorageUse = z.object({ usedBytes: bytes, limitBytes: bytes });

/** Per-class storage from the storage accounting; null unless the agent measured all three. */
export const AdminStorage = z.object({
	home: StorageUse,
	docker: StorageUse,
	recovery: StorageUse,
});
export type AdminStorage = z.infer<typeof AdminStorage>;

/** One audit row with its actor resolved for display (SPEC.md §24.11). */
export const AuditEvent = z.object({
	id: z.number().int().positive(),
	at: z.string().datetime(),
	actor: z.string(),
	/** The actor's display name when the actor is a user, otherwise null. */
	actorName: z.string().nullable(),
	action: z.string(),
	target: z.string(),
	/**
	 * Whose the target is when it is a user or a workspace: the user's or the
	 * owner's display name. Null for any other target; only the Audit tab sends it.
	 */
	targetName: z.string().nullable().optional(),
	result: z.string(),
	metadata: z.record(z.string(), z.unknown()).nullable(),
	/** How the request arrived; null on older rows and the worker's. */
	via: z.enum(["session", "api_key", "assistant"]).nullable(),
	/** The key behind a `via` of `api_key`. */
	apiKeyId: z.string().uuid().nullable(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

/**
 * The detail panel for one workspace (SPEC.md §20.1). Aggregates and port
 * facts only; never command lines, process lists or tokens (SPEC.md §20.2).
 */
export const AdminWorkspaceDetail = z.object({
	workspace: Workspace,
	owner: z.object({
		id: z.string().uuid(),
		displayName: z.string().min(1),
		email: z.string().nullable(),
		preferredUsername: z.string().nullable(),
		disabledAt: z.string().datetime().nullable(),
	}),
	quotaApplied: QuotaConfig.nullable(),
	image: AdminImageVersion,
	/** "stopped" when the workspace is not running. */
	agent: z.enum(["answering", "not_answering", "stopped"]),
	/** Live usage while the agent answers, otherwise null. */
	usage: z
		.object({
			cpuPercent: z.number().nonnegative().nullable(),
			memory: z.object({ usedBytes: bytes, totalBytes: bytes }),
			disk: z.object({ usedBytes: bytes, totalBytes: bytes }),
		})
		.strict()
		.nullable(),
	storage: AdminStorage.nullable(),
	ports: z.array(
		z
			.object({
				port: PortNumber,
				/** The short process name, never the command line. */
				command: z.string().nullable(),
				previewReachability: z.enum(["reachable", "forwarded", "denied", "unknown"]),
				system: z.boolean(),
			})
			.strict(),
	),
	previewSessions: z.array(
		z.object({ port: PortNumber, openedAt: z.string().datetime() }).strict(),
	),
	recentAudit: z.array(AuditEvent),
	capabilities: AdminCapabilities,
	/** The resource guard section (ADR 0032); `workspace` carries the student's view. */
	guardConfig: GuardConfig.nullable(),
	effectiveGuard: EffectiveGuard,
	cpuThrottle: CpuThrottle.nullable(),
	memoryFlag: MemoryFlag.nullable(),
	/** The administrator's CPU, memory, process and network limits; null uses the profile. */
	limitsConfig: WorkspaceLimits.nullable(),
	/** What the worker last set on the instance; differs from limitsConfig while pending. */
	limitsApplied: WorkspaceLimits.nullable(),
});
export type AdminWorkspaceDetail = z.infer<typeof AdminWorkspaceDetail>;

/** Body of `PUT /admin/workspaces/:id/quota`. */
export const UpdateQuotaRequest = QuotaConfig.strict();
export type UpdateQuotaRequest = z.infer<typeof UpdateQuotaRequest>;

/** True when no volume in `to` is smaller than in `from`. */
export function isQuotaGrowOnly(from: QuotaConfig, to: QuotaConfig): boolean {
	return to.homeGiB >= from.homeGiB && to.dockerGiB >= from.dockerGiB;
}

/**
 * Query string of `GET /admin/audit`. `user` matches rows the person made,
 * rows about their account, and rows about the workspace they own.
 */
export const AuditQuery = z
	.object({
		workspace: z.string().uuid().optional(),
		user: z.string().uuid().optional(),
		/** Matches actions that start with this, such as `workspace.`. */
		action: z.string().min(1).max(100).optional(),
		/** Keyset paging: return rows with an id below this. */
		before: z.coerce.number().int().positive().optional(),
	})
	.strict();
export type AuditQuery = z.infer<typeof AuditQuery>;

export const AuditPage = z.object({
	events: z.array(AuditEvent),
	/** Pass as `before` for the next page; null on the last page. */
	nextBefore: z.number().int().positive().nullable(),
});
export type AuditPage = z.infer<typeof AuditPage>;

/** One traffic-shaping class as the Health tab shows it (SPEC.md §23.6). */
export const HealthShapingClass = z.object({
	rateMbit: z.number().int().positive(),
	/** Mbit/s sent between the two newest samples; null when they cannot be compared. */
	usedMbit: z.number().nonnegative().nullable(),
});
export type HealthShapingClass = z.infer<typeof HealthShapingClass>;

/** Body of `GET /admin/health` (SPEC.md §25.6). */
export const HealthReport = z.object({
	/** When the newest sample was taken; null when there is none. */
	sampledAt: z.string().datetime().nullable(),
	/** True when the newest sample is older than 2 minutes, or missing. */
	workerStale: z.boolean(),
	/** A newer portikus package in the apt repository; null when none or unknown. */
	packageUpdate: z.object({ installed: z.string(), available: z.string() }).nullable(),
	/** The controller as the newest sample saw it; null when no sample says. */
	controller: z
		.object({
			reachable: z.boolean(),
			errorCode: z.string().nullable(),
		})
		.nullable(),
	host: z
		.object({
			loadAverage: z.tuple([z.number(), z.number(), z.number()]),
			cpuCount: z.number().int().positive(),
			memory: z.object({ usedBytes: bytes, totalBytes: bytes }),
			pool: z.object({
				usedBytes: bytes,
				totalBytes: bytes,
				/** Thin-pool metadata use; null when the host has not reported it. */
				metadataPercent: z.number().nonnegative().nullable(),
			}),
			profileLimits: ProfileLimits,
			image: AliasImage,
		})
		.nullable(),
	/** The upload shaping classes, a class null when it is off; null when the host reports none. */
	shaping: z
		.object({
			workspaces: HealthShapingClass.nullable(),
			tunnel: HealthShapingClass.nullable(),
		})
		.nullable()
		.default(null),
	workspacesByState: z.record(z.string(), z.number().int().nonnegative()),
	agents: z.object({
		answering: z.number().int().nonnegative(),
		running: z.number().int().nonnegative(),
	}),
	last24h: z.object({
		startFailures: z.number().int().nonnegative(),
		stopFailures: z.number().int().nonnegative(),
		forcedStops: z.number().int().nonnegative(),
		provisionFailures: z.number().int().nonnegative(),
		controllerOutages: z.number().int().nonnegative(),
		signInFailures: z.number().int().nonnegative(),
		previewRefusals: z.number().int().nonnegative(),
	}),
	/** Throttled, network-slowed or memory-flagged workspaces (ADR 0032, ADR 0089). */
	guard: z.array(
		z.object({
			workspaceId: z.string().uuid(),
			owner: z.object({ id: z.string().uuid(), displayName: z.string().min(1) }),
			cpuThrottle: CpuThrottle.nullable(),
			memoryFlag: MemoryFlag.nullable(),
			networkThrottle: NetworkThrottle.nullable(),
		}),
	),
});
export type HealthReport = z.infer<typeof HealthReport>;

/**
 * One process of a running instance, read from `/proc` through Incus for the
 * administrator (ADR 0037). The short name only, never a command line
 * (SPEC.md §20.1); the controller has already cleaned it.
 */
export const InstanceProcess = z
	.object({
		pid: z.number().int().positive(),
		uid: z.number().int().nonnegative(),
		/** The kernel's short name, at most 15 characters, no control characters. */
		name: z
			.string()
			.max(15)
			.regex(/^[^\p{Cc}\p{Cf}]*$/u),
		startTicks: z.number().int().nonnegative(),
		/** CPU over one second, as a share of the instance's whole CPU limit. */
		cpuPercent: z.number().nonnegative(),
		residentBytes: z.number().int().nonnegative(),
		/** PID 1, another user's process, the agent or the tmux server. */
		protected: z.boolean(),
	})
	.strict();
export type InstanceProcess = z.infer<typeof InstanceProcess>;

/**
 * The administrator's latest process snapshot of a workspace (ADR 0037).
 * `takenAt` stays null until the worker has answered the newest request;
 * `error` is a code, never text from the workspace.
 */
export const AdminProcessSnapshot = z.object({
	requestedAt: z.string().datetime().nullable(),
	takenAt: z.string().datetime().nullable(),
	processes: z.array(InstanceProcess),
	error: z.string().nullable(),
});
export type AdminProcessSnapshot = z.infer<typeof AdminProcessSnapshot>;

/** Where a first sign-in without an invitation is sent (SPEC.md section 24.13). */
export const NOT_INVITED_PATH = "/not-invited";

/**
 * Where a sign-in is sent when an account made under an earlier sign-in
 * provider already has its ID (SPEC.md section 24.13).
 */
export const ACCOUNT_CONFLICT_PATH = "/account-conflict";

/**
 * The body of `POST /admin/invitations`. `username` is an Entra user
 * principal name or an LDAP username, matched instead of email for those
 * providers; leave it out to match the email (SPEC.md section 24.13).
 */
export const CreateInvitationRequest = z
	.object({
		email: z.string().trim().toLowerCase().email().max(254),
		username: z.string().trim().toLowerCase().min(1).max(254).optional(),
		name: z.string().trim().min(1, "Enter a name").max(100),
		role: Role,
		sendEmail: z
			.boolean()
			.optional()
			.describe(
				"Email the invitation link. Works only when the site's account email is on; leave it out otherwise.",
			),
	})
	.strict();
export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequest>;

/** An invitation nobody has claimed or revoked yet. */
export const Invitation = z.object({
	id: z.string().uuid(),
	email: z.string(),
	username: z.string().nullable(),
	displayName: z.string(),
	role: Role,
	createdAt: z.string().datetime(),
});
export type Invitation = z.infer<typeof Invitation>;

/** A new invitation, and whether its email went out. */
export const CreateInvitationResponse = Invitation.extend({ emailed: z.boolean() });
export type CreateInvitationResponse = z.infer<typeof CreateInvitationResponse>;

export const InvitationList = z.object({ invitations: z.array(Invitation) });
export type InvitationList = z.infer<typeof InvitationList>;

/** The columns of an account import file, in the order the sample uses (SPEC.md section 5.1). */
export const ACCOUNT_IMPORT_COLUMNS = [
	"name",
	"email",
	"username",
	"role",
	"kind",
] as const;

/** At most this many people per import file. */
export const ACCOUNT_IMPORT_MAX_ROWS = 500;

/** At most this many bytes per import file. */
export const ACCOUNT_IMPORT_MAX_BYTES = 256 * 1024;

/**
 * The body of both import steps: the file's text. Confirm takes the same
 * text again and validates it again, never trusting the preview.
 */
export const AccountImportRequest = z
	.object({
		csv: z.string().max(ACCOUNT_IMPORT_MAX_BYTES),
		sendEmail: z
			.boolean()
			.optional()
			.describe(
				"Email each person a set-password link or their invitation link. Works only when the site's account email is on; leave it out otherwise.",
			),
	})
	.strict();
export type AccountImportRequest = z.infer<typeof AccountImportRequest>;

/** One data row of an import file as written, with what the preview found. */
export const AccountImportPreviewRow = z.object({
	/** The record number in the file, counting the header as 1. */
	line: z.number().int().positive(),
	name: z.string(),
	email: z.string(),
	username: z.string(),
	role: z.string(),
	kind: z.string(),
	status: z.enum(["valid", "invalid", "duplicate"]),
	/** Why the row is invalid or a duplicate; null when valid. */
	reason: z.string().nullable(),
});
export type AccountImportPreviewRow = z.infer<typeof AccountImportPreviewRow>;

export const AccountImportPreview = z.object({
	rows: z.array(AccountImportPreviewRow),
});
export type AccountImportPreview = z.infer<typeof AccountImportPreview>;

/**
 * What confirm did with one row. A created row carries its one-time
 * password, which leaves the server only in this response.
 */
export const AccountImportResultRow = z.object({
	line: z.number().int().positive(),
	name: z.string(),
	email: z.string(),
	username: z.string(),
	kind: z.string(),
	outcome: z.enum(["created", "invited", "skipped", "invalid", "failed"]),
	reason: z.string().nullable(),
	password: z.string().optional(),
	/** True when the link or invitation was emailed. */
	emailed: z.boolean().optional(),
});
export type AccountImportResultRow = z.infer<typeof AccountImportResultRow>;

export const AccountImportResult = z.object({ rows: z.array(AccountImportResultRow) });
export type AccountImportResult = z.infer<typeof AccountImportResult>;
