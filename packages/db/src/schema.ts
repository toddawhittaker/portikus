import type {
	ApiKeyScope,
	BackupRequestKind,
	BackupRequestState,
	CodingAgent,
	CpuThrottle,
	DesiredState,
	EgressEntryKind,
	EgressMode,
	FinishedCheckState,
	GuardConfig,
	MemoryFlag,
	NetworkThrottle,
	NotificationTone,
	PendingOperation,
	ProcessStopOutcome,
	ProcessStopSignal,
	QuotaConfig,
	Role,
	SessionMethod,
	TerminalKind,
	WorkspaceLimits,
	WorkspaceState,
} from "@portikus/contracts";
import type { ColumnType, Generated } from "kysely";
import type * as ai from "./schema-ai.js";
import type {
	AccountLinkIntentsTable,
	AccountLinksTable,
	LtiContextsTable,
	LtiDeepLinkRequestsTable,
	LtiLoginStatesTable,
	LtiMembershipRemovalsTable,
	LtiMembershipsTable,
	LtiRosterMembersTable,
	LtiStarterLaunchesTable,
} from "./schema-lti.js";

/** The profile eth0's upload and download caps, as Incus spells them (`10Mbit`). */
interface ProfileNetworkCaps {
	up: string | null;
	down: string | null;
}

/**
 * Kysely Database interface for the Portikus control plane. The tables are
 * the sum of the migrations listed in migrations/index.ts, in order
 * (SPEC section 26, STACK section 6).
 */
export interface Database {
	users: UsersTable;
	sessions: SessionsTable;
	user_second_factors: UserSecondFactorsTable;
	user_recovery_codes: UserRecoveryCodesTable;
	account_invitations: AccountInvitationsTable;
	workspaces: WorkspacesTable;
	workspace_connections: WorkspaceConnectionsTable;
	terminals: TerminalsTable;
	projects: ProjectsTable;
	settings: SettingsTable;
	audit_events: AuditEventsTable;
	preview_grants: PreviewGrantsTable;
	preview_sessions: PreviewSessionsTable;
	recovery_points: RecoveryPointsTable;
	health_samples: HealthSamplesTable;
	lti_login_states: LtiLoginStatesTable;
	lti_contexts: LtiContextsTable;
	lti_memberships: LtiMembershipsTable;
	lti_membership_removals: LtiMembershipRemovalsTable;
	lti_roster_members: LtiRosterMembersTable;
	lti_deep_link_requests: LtiDeepLinkRequestsTable;
	lti_starter_launches: LtiStarterLaunchesTable;
	project_shares: ProjectSharesTable;
	project_share_views: ProjectShareViewsTable;
	live_help_sessions: LiveHelpSessionsTable;
	agent_usage_days: AgentUsageDaysTable;
	account_links: AccountLinksTable;
	account_link_intents: AccountLinkIntentsTable;
	workspace_usage_samples: WorkspaceUsageSamplesTable;
	notifications: NotificationsTable;
	workspace_process_snapshots: WorkspaceProcessSnapshotsTable;
	api_request_samples: ApiRequestSamplesTable;
	egress_entries: EgressEntriesTable;
	egress_blocked_names: EgressBlockedNamesTable;
	egress_blocked_entries: EgressBlockedEntriesTable;
	backup_requests: BackupRequestsTable;
	backup_status: BackupStatusTable;
	package_survey_days: PackageSurveyDaysTable;
	package_survey_counts: PackageSurveyCountsTable;
	docker_seed: DockerSeedTable;
	docker_seed_jobs: DockerSeedJobsTable;
	docker_image_pulls: DockerImagePullsTable;
	docker_image_presence: DockerImagePresenceTable;
	signin_counters: SigninCountersTable;
	account_email_tokens: AccountEmailTokensTable;
	check_runs: CheckRunsTable;
	api_keys: ApiKeysTable;
	ai_settings: ai.AiSettingsTable;
	assistant_conversations: ai.AssistantConversationsTable;
	assistant_events: ai.AssistantEventsTable;
	assistant_approvals: ai.AssistantApprovalsTable;
	ai_usage_days: ai.AiUsageDaysTable;
	model_prices: ai.ModelPricesTable;
	price_runs: ai.PriceRunsTable;
	price_proposals: ai.PriceProposalsTable;
	agent_provider_keys: AgentProviderKeysTable;
	workspace_process_stops: WorkspaceProcessStopsTable;
}

interface UsersTable {
	id: Generated<string>;
	/**
	 * `urn:portikus:dex` for every Dex account whatever Dex's URL (since
	 * 0044_dex_account_issuer), `lti:<platform issuer>` for a course account.
	 */
	oidc_issuer: string;
	oidc_subject: string;
	/**
	 * A Dex account's upstream identity namespace, the provider and its
	 * issuer or tenant (since 0070_upstream_issuer); null until its next
	 * sign-in, and always null on an `lti:` account.
	 */
	upstream_issuer: ColumnType<string | null, string | null | undefined, string | null>;
	email: string | null;
	display_name: string;
	/** The effective role every check reads: the higher of the two below. */
	role: Role;
	/** The role this account's own sign-in gave last time; defaults to `role` on insert. */
	provider_role: ColumnType<Role, Role | undefined, Role>;
	/** Null, instructor or administrator, stored by Portikus; never on an `lti:` account. */
	granted_role: ColumnType<string | null, string | null | undefined, string | null>;
	/** The `preferred_username` claim; the workspace label comes from it. */
	preferred_username: string | null;
	disabled_at: ColumnType<Date | null, string | null, string | null>;
	/** While set, the account can only change its password (SPEC.md section 5.3). */
	must_change_password: ColumnType<boolean, boolean | undefined, boolean>;
	/** Per-user grace period override; null means use the global setting. */
	shutdown_grace_seconds: number | null;
	/** Editor preferences the user has changed; the API fills in the rest. */
	editor_settings: ColumnType<Record<string, unknown>, string | undefined, string>;
	last_login_at: ColumnType<Date | null, string | null, string | null>;
	/** Optional profile links; never used for authorization. */
	profile_github: string | null;
	profile_website: string | null;
	/** The profile picture, png or jpeg, capped by the API. */
	picture: Buffer | null;
	picture_type: string | null;
	picture_updated_at: ColumnType<Date | null, string | null, string | null>;
	/** The acceptable-use version this user accepted; null for never. */
	acceptable_use_version: ColumnType<
		number | null,
		number | null | undefined,
		number | null
	>;
	acceptable_use_accepted_at: ColumnType<
		Date | null,
		string | null | undefined,
		string | null
	>;
	/** An administrator's hold: retention never deletes this account (SPEC.md section 25.10). */
	retention_hold: Generated<boolean>;
	/** When the retention warning email was accepted; set only by the retention functions, cleared by a hold. */
	retention_warned_at: ColumnType<Date | null, never, null>;
	created_at: ColumnType<Date, string | undefined, never>;
	updated_at: ColumnType<Date, string | undefined, string>;
}

interface SessionsTable {
	id: string;
	user_id: string;
	created_at: ColumnType<Date, string | undefined, never>;
	expires_at: ColumnType<Date, string, string>;
	/** How the session started: 'oidc', 'lti' or 'link'. */
	method: ColumnType<SessionMethod, SessionMethod | undefined, never>;
	/** The linked course identity that launched this session; only for 'lti'. */
	course_user_id: ColumnType<string | null, string | null | undefined, never>;
	/** When this session passed the second-factor check (SPEC.md section 24.13). */
	second_factor_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/** The last request on this session, for the idle limit; written at most once a minute. */
	last_seen_at: ColumnType<Date, string | undefined, string>;
}

/** A second factor of a Dex local-password account (SPEC.md section 24.13). */
interface UserSecondFactorsTable {
	id: Generated<string>;
	user_id: string;
	kind: "totp" | "webauthn";
	/** A TOTP secret encrypted at rest, or a passkey's credential data. */
	secret: string;
	label: string;
	/** The last accepted TOTP time step, so a code works once. bigint arrives as a string. */
	last_step: ColumnType<string | null, number | null | undefined, number | null>;
	created_at: ColumnType<Date, string | undefined, never>;
	last_used_at: ColumnType<Date | null, string | null | undefined, string | null>;
}

/** An administrator's invitation; claiming it creates the account (SPEC.md section 24.13). */
interface AccountInvitationsTable {
	id: Generated<string>;
	/** Lower-case. */
	email: string;
	/** An Entra user principal name or LDAP username; matched instead of email when set. */
	username: string | null;
	display_name: string;
	role: Role;
	created_by: string | null;
	created_at: ColumnType<Date, string | undefined, never>;
	claimed_by: string | null;
	claimed_at: ColumnType<Date | null, string | null | undefined, string | null>;
	revoked_at: ColumnType<Date | null, string | null | undefined, string | null>;
}

/** A single-use recovery code, stored as a SHA-256 hash. */
interface UserRecoveryCodesTable {
	user_id: string;
	code_hash: string;
	used_at: ColumnType<Date | null, string | null | undefined, string | null>;
}

interface WorkspacesTable {
	id: Generated<string>;
	owner_user_id: string;
	/** DNS label naming the container hostname and preview hosts. */
	label: string;
	incus_instance_name: string | null;
	state: WorkspaceState;
	desired_state: Generated<DesiredState>;
	image_version: string | null;
	quota_config: ColumnType<QuotaConfig | null, string | null, string | null>;
	error_code: string | null;
	error_message: string | null;
	last_active_connection_at: ColumnType<Date | null, string | null, string | null>;
	shutdown_deadline: ColumnType<Date | null, string | null, string | null>;
	disconnected_at: ColumnType<Date | null, string | null, string | null>;
	agent_token: string | null;
	agent_address: string | null;
	/** "reset-docker", "rebuild", "rebuild-reset-docker" (ADR 0021) or "replace-home". */
	pending_operation: PendingOperation | null;
	/** For "replace-home": `{ restoreRequestId }`. */
	pending_operation_args: ColumnType<
		unknown | null,
		string | null | undefined,
		string | null
	>;
	pending_operation_at: ColumnType<Date | null, string | null, string | null>;
	/** The user id that asked for the operation. */
	pending_operation_by: string | null;
	/** Set while an administrator has the workspace archived. */
	archived_at: ColumnType<Date | null, string | null, string | null>;
	/** The sizes the worker last applied to the volumes. */
	quota_applied: ColumnType<QuotaConfig | null, string | null, string | null>;
	/** Per-workspace guard overrides; a missing key uses the settings value. */
	guard_config: ColumnType<
		GuardConfig | null,
		string | null | undefined,
		string | null
	>;
	/** Set while the guard has lowered the CPU allowance. */
	cpu_throttle: ColumnType<
		CpuThrottle | null,
		string | null | undefined,
		string | null
	>;
	/** When each recent throttle began, trimmed to the hold window. */
	cpu_throttle_recent: ColumnType<Date[], string[] | undefined, string[]>;
	/** Set while the workspace is flagged for high memory. */
	memory_flag: ColumnType<MemoryFlag | null, string | null | undefined, string | null>;
	/** Set while the network guard has slowed one or both directions (ADR 0089). */
	network_throttle: ColumnType<
		NetworkThrottle | null,
		string | null | undefined,
		string | null
	>;
	/** Per-workspace CPU, memory, process and network limits; a missing key uses the site's. */
	limits_config: ColumnType<
		WorkspaceLimits | null,
		string | null | undefined,
		string | null
	>;
	/** The limits the worker last set on the instance. */
	limits_applied: ColumnType<
		WorkspaceLimits | null,
		string | null | undefined,
		string | null
	>;
	last_activity_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/** When the idle stop happens unless the student answers. */
	idle_stop_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/** The student's hold over grace and idle stop ends then. */
	keep_running_until: ColumnType<Date | null, string | null | undefined, string | null>;
	/** Start retries spent since the last good start (SPEC.md section 6). */
	start_retries: Generated<number>;
	/** When the workspace last went into error; start retries wait from it. */
	errored_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/** The UTC day the package survey last read this workspace (ADR 0042). */
	package_surveyed_on: ColumnType<
		Date | null,
		string | null | undefined,
		string | null
	>;
	created_at: ColumnType<Date, string | undefined, never>;
	updated_at: ColumnType<Date, string | undefined, string>;
}

interface TerminalsTable {
	id: Generated<string>;
	workspace_id: string;
	name: string;
	cwd: string;
	position: Generated<number>;
	project_id: string | null;
	/** This terminal's own colour scheme, "dark" or "light". */
	theme: Generated<string>;
	/** "claude" or "codex" when a launcher started it; null for a shell. */
	agent: CodingAgent | null;
	/** "terminal" or "chat" (SPEC.md §10.8); older rows are "terminal". */
	kind: Generated<TerminalKind>;
	/** `git stash create` object for this agent session (SPEC.md §10.9). */
	baseline_object_id: string | null;
	/** HEAD at the moment that baseline was taken (SPEC.md §10.9, §12.7). */
	baseline_head: string | null;
	/** Recovery point made before this agent session (SPEC.md §10.9). */
	recovery_point_id: string | null;
	created_at: ColumnType<Date, string | undefined, never>;
	ended_at: ColumnType<Date | null, string | null, string | null>;
}

interface ProjectsTable {
	id: Generated<string>;
	workspace_id: string;
	slug: string;
	name: string;
	path: string;
	state: Generated<string>;
	source: string;
	/**
	 * The identity of the directory this project lives in, as the agent
	 * reports it. Null until a listing fills it in.
	 */
	directory_id: string | null;
	layout: ColumnType<Record<string, unknown> | null, string | null, string | null>;
	created_at: ColumnType<Date, string | undefined, never>;
	archived_at: ColumnType<Date | null, string | null, string | null>;
	/** When the worker last checked this project for a periodic point. */
	recovery_checked_at: ColumnType<Date | null, string | null, string | null>;
	/** When a listing first found the directory gone; null while it is there (SPEC.md 7.6). */
	missing_since: ColumnType<Date | null, string | null | undefined, string | null>;
	/** Bumped by every layout write; the layout's ETag (ADR 0063). */
	layout_version: Generated<number>;
	/** The chat picker values last used here; values only, never content (ADR 0012). */
	chat_settings: ColumnType<
		Record<string, unknown> | null,
		string | null,
		string | null
	>;
}

interface SettingsTable {
	id: number;
	shutdown_grace_seconds: number;
	/** Runtime log level for every service; null means use each LOG_LEVEL. */
	log_level: string | null;
	/** Resource guard defaults (ADR 0032); each has a column default. */
	cpu_guard_threshold_percent: Generated<number>;
	memory_guard_threshold_percent: Generated<number>;
	guard_window_minutes: Generated<number>;
	cpu_throttle_share_percent: Generated<number>;
	/** 0 means never stop by idle. */
	idle_stop_minutes: Generated<number>;
	/** Quiet minutes before a throttle lifts on its own. */
	cpu_idle_lift_minutes: Generated<number>;
	/** CPU percent below which a throttled workspace counts as quiet; 0 turns lifting off. */
	cpu_idle_lift_percent: Generated<number>;
	/** Throttles within the hold hours that make one survive a restart; 0 turns it off. */
	cpu_throttle_hold_after: Generated<number>;
	cpu_throttle_hold_hours: Generated<number>;
	/** The network guard (ADR 0089); each throttle rate is below its threshold. */
	network_guard_enabled: Generated<boolean>;
	network_guard_window_minutes: Generated<number>;
	network_guard_up_threshold_mbit: Generated<number>;
	network_guard_down_threshold_mbit: Generated<number>;
	network_throttle_up_mbit: Generated<number>;
	network_throttle_down_mbit: Generated<number>;
	network_guard_lift_minutes: Generated<number>;
	/** The profile eth0 caps the worker last saw, as Incus spells them; null before the first tick. */
	profile_network_caps: ColumnType<
		ProfileNetworkCaps | null,
		string | null | undefined,
		string | null
	>;
	/** The site's workspace limits; a workspace's own override wins (SPEC.md section 19.4). */
	workspace_cpu: Generated<number>;
	workspace_memory_mib: Generated<number>;
	workspace_processes: Generated<number>;
	workspace_network_up_mbit: Generated<number>;
	workspace_network_down_mbit: Generated<number>;
	/** Home and Docker volume sizes a new workspace gets, in GiB. */
	workspace_home_gib: Generated<number>;
	workspace_docker_gib: Generated<number>;
	/** How far ahead a student may hold a workspace up; 0 turns holds off. */
	keep_running_max_hours: Generated<number>;
	/** Whether students see the microphone (SPEC.md section 25.10). */
	voice_input_enabled: Generated<boolean>;
	/** The languages whose language servers the editor may run; empty means none (SPEC.md section 13.6). */
	code_help_languages: Generated<string[]>;
	/** Whether the site emails reset and invitation links (SPEC.md section 5.3). */
	account_email_enabled: Generated<boolean>;
	/** Months a student's data is kept after their last course closes or they leave it (SPEC.md section 25.10). */
	student_retention_months: Generated<number>;
	/** Whether each administrator alert is raised now (SPEC.md sections 24.4 and 24.13). */
	alert_reboot_raised: Generated<boolean>;
	alert_signin_raised: Generated<boolean>;
	alert_root_fs_raised: Generated<boolean>;
	alert_incus_raised: Generated<boolean>;
	/** Whether the daily audit pruning is paused for an incident (SPEC.md section 24.11). */
	audit_retention_hold: Generated<boolean>;
	/** Whether every account that is not staff is refused (SPEC.md section 5.1). */
	staff_only: Generated<boolean>;
	/** When the weekly administrator digest last went out; null until the first. */
	digest_sent_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/**
	 * Migration 0090's mark of kept administrator alerts sent off the site.
	 * No longer read: each kept row carries its own mark since 0091.
	 */
	alert_kept_forwarded_at: ColumnType<Date, string | undefined, string>;
	/** When the worker last found the workspace controller answering. */
	controller_checked_at: ColumnType<
		Date | null,
		string | null | undefined,
		string | null
	>;
	/** Null means the built-in default statement. */
	acceptable_use_text: string | null;
	acceptable_use_version: Generated<number>;
	/** Workspace egress policy; the version rises with every write. */
	egress_mode: Generated<EgressMode>;
	egress_presets: Generated<string[]>;
	egress_ports: Generated<number[]>;
	egress_version: Generated<number>;
	egress_applied_version: number | null;
	egress_applied_at: ColumnType<Date | null, string | null | undefined, string | null>;
	egress_apply_error: string | null;
	/** Shared Docker pull storage. */
	docker_ghcr_enabled: Generated<boolean>;
	docker_seed_max_gib: Generated<number>;
	docker_seed_images: ColumnType<string[], string | undefined, string>;
	docker_seed_images_set: Generated<boolean>;
	/** Whether the API runs the coding-agents update each night (SPEC.md section 22.6). */
	coding_agents_auto_update: Generated<boolean>;
	/** The last whole-server restore the API took from its marker file (SPEC.md 24.9). */
	restore_id: ColumnType<string | null, string | null | undefined, string | null>;
	restore_backup_date: ColumnType<
		Date | null,
		string | null | undefined,
		string | null
	>;
	restored_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/** Null while the restore notice still shows. */
	restore_dismissed_at: ColumnType<
		Date | null,
		string | null | undefined,
		string | null
	>;
	restore_dismissed_by: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
	updated_at: ColumnType<Date, string | undefined, string>;
	updated_by: string | null;
}

interface WorkspaceConnectionsTable {
	id: Generated<string>;
	workspace_id: string;
	connected_at: ColumnType<Date, string | undefined, never>;
	last_seen_at: ColumnType<Date, string | undefined, string>;
}

interface AuditEventsTable {
	id: Generated<number>;
	actor: string;
	target: string;
	action: string;
	at: ColumnType<Date, string | undefined, never>;
	result: string;
	metadata: ColumnType<Record<string, unknown> | null, string | null, string | null>;
	/** How the request arrived; null for older rows and the worker's. */
	via: ColumnType<
		"session" | "api_key" | "assistant" | null,
		string | null | undefined,
		never
	>;
	/** The key behind a `via` of `api_key`; no foreign key, so the row outlives the key. */
	api_key_id: ColumnType<string | null, string | null | undefined, never>;
	/** The request's log ID, joining the row to its journal lines; null outside a request. */
	request_id: ColumnType<string | null, string | null | undefined, never>;
}

interface PreviewGrantsTable {
	id: Generated<string>;
	user_id: string;
	/** The main Portikus session the preview session will live with. */
	session_id: string;
	workspace_id: string;
	port: number;
	preview_host: string;
	presentation: string;
	ticket_hash: string;
	expires_at: ColumnType<Date, string, string>;
	consumed_at: ColumnType<Date | null, string | null, string | null>;
	created_at: ColumnType<Date, string | undefined, never>;
	/** Set when an instructor opened this preview through live help (ADR 0063). */
	live_help_session_id: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
}

interface PreviewSessionsTable {
	id: Generated<string>;
	token_hash: string;
	user_id: string;
	session_id: string;
	workspace_id: string;
	port: number;
	preview_host: string;
	created_at: ColumnType<Date, string | undefined, never>;
	revoked_at: ColumnType<Date | null, string | null, string | null>;
	/** Set when an instructor opened this preview through live help (ADR 0063). */
	live_help_session_id: ColumnType<
		string | null,
		string | null | undefined,
		string | null
	>;
}

interface RecoveryPointsTable {
	id: string;
	project_id: string;
	workspace_id: string;
	reason: string;
	created_at: ColumnType<Date, string | undefined, never>;
	/** A user id, or "worker". */
	created_by: string;
	/** Postgres returns bigint as a string. */
	size_bytes: ColumnType<string, number | string, number | string>;
	sha256: string;
	fingerprint: string;
	expires_at: ColumnType<Date, string, string>;
}

interface HealthSamplesTable {
	id: Generated<string>;
	observed_at: ColumnType<Date, string | undefined, never>;
	/** A HealthSample from @portikus/contracts. */
	sample: ColumnType<Record<string, unknown>, string, never>;
}

/** One reading of a running workspace's CPU time and memory from Incus, each minute. */
interface WorkspaceUsageSamplesTable {
	id: Generated<string>;
	workspace_id: string;
	observed_at: ColumnType<Date, string, never>;
	/** Postgres returns bigint as a string. */
	cpu_usage_ns: ColumnType<string, number | string, never>;
	/** The instance's boot marker (host PID of its init), or null; see InstanceUsage. */
	boot_marker: ColumnType<string | null, number | null | undefined, never>;
	cpu_limit: number;
	memory_bytes: ColumnType<string, number | string, never>;
	memory_limit_bytes: ColumnType<string, number | string, never>;
	/** eth0 bytes received and sent since boot; null in samples from before they were kept. */
	rx_bytes: ColumnType<string | null, number | string | null | undefined, never>;
	tx_bytes: ColumnType<string | null, number | string | null | undefined, never>;
}

/** A student's read-only share of one project; at most one open per project (ADR 0057). */
interface ProjectSharesTable {
	id: Generated<string>;
	project_id: string;
	started_at: ColumnType<Date, string | undefined, never>;
	ends_at: ColumnType<Date, string, string>;
	/** Set when the student stops it or a new share replaces an expired one. */
	ended_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/**
	 * The course whose instructors may see the share (SPEC.md section 5.2). Optional
	 * in inserts until the share routes write it; null only on an ended share.
	 */
	course_id: ColumnType<string | null, string | null | undefined, string | null>;
}

/** A student's live help session with one instructor; at most one open per workspace (ADR 0063). */
interface LiveHelpSessionsTable {
	id: Generated<string>;
	workspace_id: string;
	project_id: string;
	helper_user_id: string;
	course_id: string;
	/** Whether the instructor may type; only the student changes it. */
	typing: Generated<boolean>;
	started_at: ColumnType<Date, string | undefined, never>;
	ends_at: ColumnType<Date, string, string>;
	ended_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/** A LiveHelpEndReason, set with `ended_at`. */
	end_reason: ColumnType<string | null, string | null | undefined, string | null>;
}

/** An instructor who opened a share, for the student's viewer list. */
interface ProjectShareViewsTable {
	share_id: string;
	viewer_user_id: string;
	first_viewed_at: ColumnType<Date, string | undefined, never>;
	last_viewed_at: ColumnType<Date, string | undefined, string>;
}

/**
 * One workspace-agent boot's running coding-agent totals for one UTC day,
 * agent and model (ADR 0057). Counts only. bigint and numeric arrive as strings.
 */
interface AgentUsageDaysTable {
	user_id: string;
	boot_id: string;
	/** The UTC day, as YYYY-MM-DD on insert. */
	day: ColumnType<Date, string, string>;
	agent: CodingAgent;
	model: string;
	sessions: ColumnType<string, number | undefined, number>;
	input_tokens: ColumnType<string, number | undefined, number>;
	output_tokens: ColumnType<string, number | undefined, number>;
	cache_read_tokens: ColumnType<string, number | undefined, number>;
	cache_write_tokens: ColumnType<string, number | undefined, number>;
	cost_usd: ColumnType<string | null, number | null | undefined, number | null>;
	lines_added: ColumnType<string, number | undefined, number>;
	lines_removed: ColumnType<string, number | undefined, number>;
	updated_at: ColumnType<Date, string | undefined, string>;
}

/** One finished check run of one project ("Check result metadata", SPEC.md §25). */
interface CheckRunsTable {
	id: Generated<string>;
	project_id: string;
	check_id: string;
	/** The workspace agent's own id for the run, so a run is stored once. */
	agent_run_id: string;
	state: FinishedCheckState;
	started_at: ColumnType<Date, string, never>;
	ended_at: ColumnType<Date, string, never>;
	exit_code: number | null;
	/** The tail of the output, at most 64 KiB. */
	output: ColumnType<Buffer, Buffer | undefined, never>;
}

/** One toast the user was shown, kept as their notification history (ADR 0033). */
export interface NotificationsTable {
	id: Generated<string>;
	user_id: string;
	tone: NotificationTone;
	title: string;
	body: string;
	created_at: ColumnType<Date, string | undefined, never>;
	read_at: ColumnType<Date | null, string | null | undefined, string | null>;
	site_alert: ColumnType<boolean, boolean | undefined, never>;
	kept: ColumnType<boolean, boolean | undefined, never>;
	/** A model's short explanation of an administrator alert, once written. */
	triage: ColumnType<string | null, string | null | undefined, string | null>;
	triaged_at: ColumnType<Date | null, string | null | undefined, string | null>;
	/**
	 * When the worker was done sending a kept administrator alert off the
	 * site (SPEC.md section 20.3); null while it is still to be sent.
	 */
	forwarded_to_operator_at: ColumnType<
		Date | null,
		string | null | undefined,
		string | null
	>;
}

/**
 * An administrator's latest process snapshot of one workspace (ADR 0037).
 * Short names only, never command lines (SPEC.md §20.1).
 */
interface WorkspaceProcessSnapshotsTable {
	workspace_id: string;
	requested_at: ColumnType<Date, string, string>;
	taken_at: ColumnType<Date | null, string | null | undefined, string | null>;
	processes: ColumnType<unknown | null, string | null | undefined, string | null>;
	error: string | null;
}

/**
 * One administrator request to stop or kill a process in a workspace (SPEC.md
 * sections 20.1 and 24.11). The API inserts it, the worker records `outcome`
 * and `done_at` together; no text from the workspace is stored.
 */
interface WorkspaceProcessStopsTable {
	id: Generated<string>;
	workspace_id: string;
	pid: number;
	/** The process's start time in clock ticks, so a reused pid is not signalled. */
	start_ticks: ColumnType<string, number | string, number | string>;
	signal: ProcessStopSignal;
	requested_by: ColumnType<string | null, string | null | undefined, string | null>;
	requested_at: Generated<Date>;
	outcome: ColumnType<
		ProcessStopOutcome | null,
		ProcessStopOutcome | null | undefined,
		ProcessStopOutcome | null
	>;
	done_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

/**
 * A student's coding-agent provider key, sealed with `sealSecret` (SPEC.md
 * sections 10.6 and 24.8). One row per person and provider; a revoke deletes
 * the row.
 */
interface AgentProviderKeysTable {
	user_id: string;
	provider: "anthropic" | "openai";
	/** The key sealed with `sealSecret`; never sent to a browser. */
	key_sealed: string;
	/** The last four characters of the key, for display. */
	key_hint: string;
	issued_at: Generated<Date>;
	issued_by: ColumnType<string | null, string | null | undefined, string | null>;
}

/**
 * The API's response totals for one minute: counts and a latency histogram,
 * nothing that names a route, user or workspace (SPEC.md section 25.6).
 */
interface ApiRequestSamplesTable {
	minute: Date;
	requests: number;
	client_errors: number;
	server_errors: number;
	websocket_upgrades: number;
	/** Counts per bound of API_LATENCY_BOUNDS_MS, plus one overflow bucket. */
	latency_buckets: number[];
}

/** One administrator egress entry: a host name or an IPv4 range. */
interface EgressEntriesTable {
	id: Generated<string>;
	kind: EgressEntryKind;
	value: string;
	label: string;
	created_by: string | null;
	created_at: ColumnType<Date, string | undefined, never>;
	updated_at: ColumnType<Date, string | undefined, string>;
}

/** One blocked site, refused in open mode only (ADR 0043). */
interface EgressBlockedEntriesTable {
	id: Generated<string>;
	value: string;
	label: string;
	created_by: string | null;
	created_at: ColumnType<Date, string | undefined, never>;
	updated_at: ColumnType<Date, string | undefined, string>;
}

/** Site-wide refused-name counts per day; never tied to a workspace or user. */
interface EgressBlockedNamesTable {
	day: ColumnType<Date, string, string>;
	name: string;
	source: string;
	count: number;
}

/** Backup work the admin page asked for (SPEC.md section 24.9, ADR 0024). */
interface BackupRequestsTable {
	id: Generated<string>;
	kind: BackupRequestKind;
	args: ColumnType<unknown, string | undefined, string>;
	state: ColumnType<
		BackupRequestState,
		BackupRequestState | undefined,
		BackupRequestState
	>;
	requested_by: string | null;
	requested_at: ColumnType<Date, string | undefined, string>;
	claimed_at: ColumnType<Date | null, string | null | undefined, string | null>;
	finished_at: ColumnType<Date | null, string | null | undefined, string | null>;
	error: ColumnType<string | null, string | null | undefined, string | null>;
	workspace_id: ColumnType<string | null, string | null | undefined, string | null>;
	result: ColumnType<unknown | null, string | null | undefined, string | null>;
}

/** One row: the host's last report and the worker's volume listing. */
interface BackupStatusTable {
	id: ColumnType<number, number | undefined, never>;
	host: ColumnType<unknown | null, string | null | undefined, string | null>;
	host_reported_at: ColumnType<Date | null, string | null | undefined, string | null>;
	vm: ColumnType<unknown | null, string | null | undefined, string | null>;
	vm_listed_at: ColumnType<Date | null, string | null | undefined, string | null>;
}

/** How many workspaces the package survey read on one UTC day (ADR 0042). */
interface PackageSurveyDaysTable {
	day: ColumnType<Date, string, string>;
	surveyed: number;
}

/**
 * How many surveyed workspaces had added one package on one day. Counts
 * only; no workspace or user is named (SPEC.md §20.1, ADR 0042).
 */
interface PackageSurveyCountsTable {
	day: ColumnType<Date, string, string>;
	package: string;
	workspaces: number;
}

/** The one current seed volume; no row means no seed. */
interface DockerSeedTable {
	id: ColumnType<number, number | undefined, never>;
	images: ColumnType<string[], string, string>;
	size_bytes: ColumnType<string, number, number>;
	image_version: string;
	built_at: ColumnType<Date, string, string>;
	/** Unpacked size per canonical image name; null for a seed built before sizes were measured. */
	image_bytes: ColumnType<
		Record<string, number> | null,
		string | null | undefined,
		string | null
	>;
}

/** One seed rebuild the admin page asked for; the worker drives it. */
interface DockerSeedJobsTable {
	id: Generated<string>;
	state: ColumnType<string, string | undefined, string>;
	step: ColumnType<string, string | undefined, string>;
	images: ColumnType<string[], string, string>;
	message: ColumnType<string | null, string | null | undefined, string | null>;
	requested_by: string | null;
	requested_at: ColumnType<Date, string | undefined, string>;
	finished_at: ColumnType<Date | null, string | null | undefined, string | null>;
}

/** Registry pulls per canonical image, workspace and UTC day; the report returns counts only. */
interface DockerImagePullsTable {
	image: string;
	workspace_id: string;
	/** The UTC day, as YYYY-MM-DD on insert. */
	day: ColumnType<Date, string, string>;
	pulls: number;
	first_seen: ColumnType<Date, string | undefined, string>;
	last_seen: ColumnType<Date, string | undefined, string>;
}

/** The last inventory of a workspace: which images it holds and whether a seed image is used. */
interface DockerImagePresenceTable {
	workspace_id: string;
	image: string;
	in_seed: boolean;
	used: boolean;
	sampled_at: ColumnType<Date, string | undefined, string>;
}

/** One fixed window of sign-in guesses for one scope and key (ADR 0053). */
interface SigninCountersTable {
	/** Which count: `password`, `password-account`, `second-factor` and so on. */
	scope: string;
	/** An address key, a login, or a user id. */
	key: string;
	window_started_at: ColumnType<Date, Date | string, Date | string>;
	expires_at: ColumnType<Date, Date | string, Date | string>;
	count: number;
	/** Set once the window's first refusal has been audited. */
	reported: ColumnType<boolean, boolean | undefined, boolean>;
}

interface AccountEmailTokensTable {
	id: Generated<string>;
	user_id: string;
	purpose: "reset" | "invite";
	/** SHA-256 of the token, hex; the token itself is never stored. */
	token_hash: string;
	/** The administrator who sent it; null when the account holder asked. */
	created_by: string | null;
	created_at: Generated<Date>;
	expires_at: ColumnType<Date, Date | string, Date | string>;
	/** When its mail went out; null while the send is under way. */
	sent_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	used_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	revoked_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}

interface ApiKeysTable {
	id: Generated<string>;
	user_id: string;
	name: string;
	/** SHA-256 of the key, hex; the key itself is never stored. */
	token_hash: string;
	/** The start of the key, shown so its owner can tell their keys apart. */
	display_prefix: string;
	scope: ColumnType<ApiKeyScope, ApiKeyScope | undefined, ApiKeyScope>;
	/** Days a renewal restarts the key with; null means it never expires. */
	period_days: number | null;
	created_at: Generated<Date>;
	/** Null means the key never expires. */
	expires_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	last_used_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	revoked_at: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
	revoked_by: ColumnType<string | null, string | null | undefined, string | null>;
	/** The `expires_at` the last reminder was sent for. */
	expiry_reminded_for: ColumnType<
		Date | null,
		Date | string | null | undefined,
		Date | string | null
	>;
}
