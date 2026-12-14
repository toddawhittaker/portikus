import {
	DEFAULT_ACCEPTABLE_USE_TEXT,
	LogLevel,
	type PlatformSettings,
	type UpdatePlatformSettingsRequest,
} from "@portikus/contracts";
import type { Database } from "@portikus/db";
import { type Kysely, type Selectable, sql, type Updateable } from "kysely";
import { knownCodeHelpLanguages } from "../site/switches.js";

/** The settings columns this route may write. */
export type SettingsUpdate = Partial<Updateable<Database["settings"]>>;

/** The stored level, or null when it is unset or no longer a level we know. */
function toLogLevel(value: string | null): LogLevel | null {
	if (value === null) return null;
	const parsed = LogLevel.safeParse(value);
	return parsed.success ? parsed.data : null;
}

/** The network guard values and their columns, audited together (ADR 0089). */
const NETWORK_GUARD_FIELDS = [
	["networkGuardEnabled", "network_guard_enabled"],
	["networkGuardWindowMinutes", "network_guard_window_minutes"],
	["networkGuardUpThresholdMbit", "network_guard_up_threshold_mbit"],
	["networkGuardDownThresholdMbit", "network_guard_down_threshold_mbit"],
	["networkThrottleUpMbit", "network_throttle_up_mbit"],
	["networkThrottleDownMbit", "network_throttle_down_mbit"],
	["networkGuardLiftMinutes", "network_guard_lift_minutes"],
] as const;

/** The site's workspace limits and their columns, audited together (SPEC.md section 19.4). */
const SITE_LIMIT_FIELDS = [
	["workspaceCpu", "workspace_cpu"],
	["workspaceMemoryMiB", "workspace_memory_mib"],
	["workspaceProcesses", "workspace_processes"],
	["workspaceNetworkUpMbit", "workspace_network_up_mbit"],
	["workspaceNetworkDownMbit", "workspace_network_down_mbit"],
	["workspaceHomeGiB", "workspace_home_gib"],
	["workspaceDockerGiB", "workspace_docker_gib"],
] as const;

/** The settings columns `GET` and `PUT /admin/settings` answer with. */
export const SETTINGS_COLUMNS = [
	"shutdown_grace_seconds",
	"log_level",
	"cpu_guard_threshold_percent",
	"memory_guard_threshold_percent",
	"guard_window_minutes",
	"cpu_throttle_share_percent",
	"cpu_idle_lift_minutes",
	"cpu_idle_lift_percent",
	"cpu_throttle_hold_after",
	"cpu_throttle_hold_hours",
	"idle_stop_minutes",
	"keep_running_max_hours",
	"voice_input_enabled",
	"code_help_languages",
	"account_email_enabled",
	"coding_agents_auto_update",
	"acceptable_use_text",
	"acceptable_use_version",
	"student_retention_months",
	...NETWORK_GUARD_FIELDS.map(([, column]) => column),
	...SITE_LIMIT_FIELDS.map(([, column]) => column),
	"updated_at",
] as const;

/** A settings row as `SETTINGS_COLUMNS` reads it. */
type SettingsRow = Pick<
	Selectable<Database["settings"]>,
	(typeof SETTINGS_COLUMNS)[number]
>;

/** One audit row a settings change writes, before the request's own fields. */
export type SettingsAudit = { action: string; details: Record<string, unknown> };

/**
 * Students due for deletion within 30 days with no warning yet, from the
 * same rule the daily job uses (migration 0081; SPEC.md section 25.10).
 */
export async function retentionUnwarnedCount(db: Kysely<Database>): Promise<number> {
	const { rows } = await sql<{ n: string }>`
		select count(*) as n from public.retention_students() where needs_warning
	`.execute(db);
	return Number(rows[0]?.n ?? 0);
}

export function toPlatformSettings(
	row: SettingsRow,
	unwarned: number,
): PlatformSettings {
	return {
		shutdownGraceSeconds: row.shutdown_grace_seconds,
		logLevel: toLogLevel(row.log_level),
		cpuGuardThresholdPercent: row.cpu_guard_threshold_percent,
		memoryGuardThresholdPercent: row.memory_guard_threshold_percent,
		guardWindowMinutes: row.guard_window_minutes,
		cpuThrottleSharePercent: row.cpu_throttle_share_percent,
		cpuIdleLiftMinutes: row.cpu_idle_lift_minutes,
		cpuIdleLiftPercent: row.cpu_idle_lift_percent,
		cpuThrottleHoldAfter: row.cpu_throttle_hold_after,
		cpuThrottleHoldHours: row.cpu_throttle_hold_hours,
		idleStopMinutes: row.idle_stop_minutes,
		keepRunningMaxHours: row.keep_running_max_hours,
		voiceInputEnabled: row.voice_input_enabled,
		codeHelpLanguages: knownCodeHelpLanguages(row.code_help_languages),
		accountEmailEnabled: row.account_email_enabled,
		codingAgentsAutoUpdate: row.coding_agents_auto_update,
		acceptableUseText: row.acceptable_use_text,
		acceptableUseVersion: row.acceptable_use_version,
		studentRetentionMonths: row.student_retention_months,
		networkGuardEnabled: row.network_guard_enabled,
		networkGuardWindowMinutes: row.network_guard_window_minutes,
		networkGuardUpThresholdMbit: row.network_guard_up_threshold_mbit,
		networkGuardDownThresholdMbit: row.network_guard_down_threshold_mbit,
		networkThrottleUpMbit: row.network_throttle_up_mbit,
		networkThrottleDownMbit: row.network_throttle_down_mbit,
		networkGuardLiftMinutes: row.network_guard_lift_minutes,
		workspaceCpu: row.workspace_cpu,
		workspaceMemoryMiB: row.workspace_memory_mib,
		workspaceProcesses: row.workspace_processes,
		workspaceNetworkUpMbit: row.workspace_network_up_mbit,
		workspaceNetworkDownMbit: row.workspace_network_down_mbit,
		workspaceHomeGiB: row.workspace_home_gib,
		workspaceDockerGiB: row.workspace_docker_gib,
		retentionUnwarnedCount: unwarned,
		updatedAt: row.updated_at.toISOString(),
	};
}

/**
 * Add the language set to a settings change and its audit rows, unless the
 * request leaves the set as it is. Both sides are in the contract's order, so
 * equal sets compare equal whatever order they came in.
 */
function applyCodeHelpLanguages(
	changes: SettingsUpdate,
	audits: SettingsAudit[],
	stored: readonly string[],
	requested: readonly string[] | undefined,
): void {
	if (requested === undefined) return;
	const from = knownCodeHelpLanguages(stored);
	const to = knownCodeHelpLanguages(requested);
	if (from.join() === to.join()) return;
	changes.code_help_languages = to;
	audits.push({ action: "settings.code_help_updated", details: { from, to } });
}

/** The grace period and the log level, each with its own audit row when it changes. */
function applyNamedSettings(
	changes: SettingsUpdate,
	audits: SettingsAudit[],
	before: SettingsRow,
	body: UpdatePlatformSettingsRequest,
): void {
	if (
		body.shutdownGraceSeconds !== undefined &&
		body.shutdownGraceSeconds !== before.shutdown_grace_seconds
	) {
		changes.shutdown_grace_seconds = body.shutdownGraceSeconds;
		audits.push({
			action: "settings.shutdown_grace_updated",
			details: {
				from: before.shutdown_grace_seconds,
				to: body.shutdownGraceSeconds,
			},
		});
	}
	if (body.logLevel !== undefined && body.logLevel !== toLogLevel(before.log_level)) {
		changes.log_level = body.logLevel;
		audits.push({
			action: "settings.log_level_updated",
			details: {
				from: toLogLevel(before.log_level),
				to: body.logLevel,
			},
		});
	}
}

/** The CPU and memory guard values, idle lift and throttle hold included (ADR 0032). */
const GUARD_FIELDS = [
	["cpuGuardThresholdPercent", "cpu_guard_threshold_percent"],
	["memoryGuardThresholdPercent", "memory_guard_threshold_percent"],
	["guardWindowMinutes", "guard_window_minutes"],
	["cpuThrottleSharePercent", "cpu_throttle_share_percent"],
	["cpuIdleLiftMinutes", "cpu_idle_lift_minutes"],
	["cpuIdleLiftPercent", "cpu_idle_lift_percent"],
	["cpuThrottleHoldAfter", "cpu_throttle_hold_after"],
	["cpuThrottleHoldHours", "cpu_throttle_hold_hours"],
] as const;

type GroupedField = readonly [
	keyof UpdatePlatformSettingsRequest & keyof PlatformSettings,
	keyof SettingsRow,
];

/** A group of values shares one audit row with only the keys whose value changed. */
function applyGroupedSettings(
	changes: SettingsUpdate,
	audits: SettingsAudit[],
	before: SettingsRow,
	body: UpdatePlatformSettingsRequest,
	fields: readonly GroupedField[],
	action: string,
): void {
	const from: Record<string, unknown> = {};
	const to: Record<string, unknown> = {};
	for (const [field, column] of fields) {
		const value = body[field];
		if (value === undefined || value === before[column]) continue;
		Object.assign(changes, { [column]: value });
		from[field] = before[column];
		to[field] = value;
	}
	if (Object.keys(to).length > 0) audits.push({ action, details: { from, to } });
}

/**
 * Why the network guard or site limits in a request cannot be saved, or null:
 * a throttle rate must stay below its threshold (the database refuses it
 * otherwise), and the site's CPU count cannot exceed the host's, which the
 * limits sync could never apply.
 */
export function settingsRefusal(
	before: SettingsRow,
	body: UpdatePlatformSettingsRequest,
	hostCpus: number | null,
): string | null {
	const upRate = body.networkThrottleUpMbit ?? before.network_throttle_up_mbit;
	const upThreshold =
		body.networkGuardUpThresholdMbit ?? before.network_guard_up_threshold_mbit;
	if (upRate >= upThreshold) {
		return "The upload throttle rate must be below the upload threshold.";
	}
	const downRate = body.networkThrottleDownMbit ?? before.network_throttle_down_mbit;
	const downThreshold =
		body.networkGuardDownThresholdMbit ?? before.network_guard_down_threshold_mbit;
	if (downRate >= downThreshold) {
		return "The download throttle rate must be below the download threshold.";
	}
	if (
		body.workspaceCpu !== undefined &&
		hostCpus !== null &&
		body.workspaceCpu > hostCpus
	) {
		return `This host has only ${hostCpus} CPUs.`;
	}
	return null;
}

/** Each of these is one value with its own from-to audit row. */
function applySingleSettings(
	changes: SettingsUpdate,
	audits: SettingsAudit[],
	before: SettingsRow,
	body: UpdatePlatformSettingsRequest,
): void {
	const singleFields = [
		["idleStopMinutes", "idle_stop_minutes", "settings.idle_stop_updated"],
		["keepRunningMaxHours", "keep_running_max_hours", "settings.keep_running_updated"],
		["voiceInputEnabled", "voice_input_enabled", "settings.voice_input_updated"],
		["accountEmailEnabled", "account_email_enabled", "settings.account_email_updated"],
		[
			"studentRetentionMonths",
			"student_retention_months",
			"settings.student_retention_updated",
		],
		[
			"codingAgentsAutoUpdate",
			"coding_agents_auto_update",
			"settings.coding_agents_auto_update_updated",
		],
	] as const;
	for (const [field, column, action] of singleFields) {
		const value = body[field];
		if (value === undefined || value === before[column]) continue;
		Object.assign(changes, { [column]: value });
		audits.push({ action, details: { from: before[column], to: value } });
	}
}

/**
 * Any change to the text everyone sees asks everyone to accept again; the
 * audit row holds versions, never the text.
 */
function applyAcceptableUse(
	changes: SettingsUpdate,
	audits: SettingsAudit[],
	before: SettingsRow,
	requested: string | null | undefined,
): void {
	if (requested === undefined) return;
	changes.acceptable_use_text = requested;
	const oldText = before.acceptable_use_text ?? DEFAULT_ACCEPTABLE_USE_TEXT;
	const newText = requested ?? DEFAULT_ACCEPTABLE_USE_TEXT;
	if (oldText !== newText) {
		changes.acceptable_use_version = before.acceptable_use_version + 1;
		audits.push({
			action: "settings.acceptable_use_updated",
			details: {
				fromVersion: before.acceptable_use_version,
				toVersion: before.acceptable_use_version + 1,
			},
		});
	}
}

/** Add every value the request changes, with its audit rows, to a settings change. */
export function applySettingsRequest(
	changes: SettingsUpdate,
	audits: SettingsAudit[],
	current: SettingsRow,
	body: UpdatePlatformSettingsRequest,
): void {
	applyNamedSettings(changes, audits, current, body);
	applyGroupedSettings(
		changes,
		audits,
		current,
		body,
		GUARD_FIELDS,
		"settings.resource_guard_updated",
	);
	applyGroupedSettings(
		changes,
		audits,
		current,
		body,
		NETWORK_GUARD_FIELDS,
		"settings.network_guard_updated",
	);
	applyGroupedSettings(
		changes,
		audits,
		current,
		body,
		SITE_LIMIT_FIELDS,
		"settings.workspace_limits_updated",
	);
	applySingleSettings(changes, audits, current, body);
	applyCodeHelpLanguages(
		changes,
		audits,
		current.code_help_languages,
		body.codeHelpLanguages,
	);
	applyAcceptableUse(changes, audits, current, body.acceptableUseText);
}
