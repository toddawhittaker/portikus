import {
	CpuIdleLiftMinutes,
	CpuIdleLiftPercent,
	CpuThrottleHoldAfter,
	CpuThrottleHoldHours,
	LimitCpu,
	LimitMemoryMiB,
	LimitNetworkMbit,
	LimitProcesses,
	NetworkGuardLiftMinutes,
	NetworkGuardWindowMinutes,
	StudentRetentionMonths,
	WorkspaceVolumeGiB,
} from "@portikus/contracts";
import type { z } from "zod";
import { graceMinutes, parseGraceMinutes } from "../graceText.js";
import { GUARD_FIELDS, type GuardKey, parseGuardValue } from "../guardFields.js";
import { hostLimitRefused, hostUnknownRefused } from "../hostRefusal.js";

/**
 * The platform settings the When workspaces stop, Resource guard, Network
 * guard, Workspace limits and Student data sections hold as numbers.
 */
export type NumberKey =
	| "shutdownGraceSeconds"
	| "idleStopMinutes"
	| "keepRunningMaxHours"
	| "guardWindowMinutes"
	| "cpuGuardThresholdPercent"
	| "cpuThrottleSharePercent"
	| "cpuIdleLiftMinutes"
	| "cpuIdleLiftPercent"
	| "cpuThrottleHoldAfter"
	| "cpuThrottleHoldHours"
	| "memoryGuardThresholdPercent"
	| "networkGuardWindowMinutes"
	| "networkGuardUpThresholdMbit"
	| "networkGuardDownThresholdMbit"
	| "networkThrottleUpMbit"
	| "networkThrottleDownMbit"
	| "networkGuardLiftMinutes"
	| "workspaceCpu"
	| "workspaceMemoryMiB"
	| "workspaceProcesses"
	| "workspaceNetworkUpMbit"
	| "workspaceNetworkDownMbit"
	| "workspaceHomeGiB"
	| "workspaceDockerGiB"
	| "studentRetentionMonths";

/** The one on-or-off setting these sections share: a tick box, not a number. */
export type FlagKey = "networkGuardEnabled";

export interface NumberSetting {
	label: string;
	unit: string;
	/** What it does, in one short line, shown with the box (SPEC.md sections 6.4 and 19.4). */
	description: string;
	/** The full explanation, behind a "More about" disclosure; absent when the line says it all. */
	more?: string;
	/** The default, the range, and where else it is set. */
	meta: string;
	/** What to enter instead, shown under the field. */
	error: string;
	inputMode: "numeric" | "decimal";
	/** The stored value as the box shows it. */
	toText: (value: number) => string;
	/** The box's text as the value to store, or null when it is not allowed. */
	parse: (text: string) => number | null;
}

const PER_WORKSPACE = "Per workspace too.";

/** A setting the per-workspace guard dialog shares: its label, unit and range come from there. */
function shared(
	key: GuardKey,
	text: { description: string; more?: string; meta: string },
): NumberSetting {
	const field = GUARD_FIELDS.find((item) => item.key === key);
	if (!field) throw new Error(`no guard field ${key}`);
	return {
		label: field.label,
		unit: field.unit,
		error: field.rangeText,
		inputMode: "numeric",
		toText: String,
		parse: (value) => parseGuardValue(key, value),
		...text,
	};
}

function whole(schema: z.ZodType<number>) {
	return (text: string): number | null => {
		const trimmed = text.trim();
		if (!/^\d+$/.test(trimmed)) return null;
		const parsed = schema.safeParse(Number(trimmed));
		return parsed.success ? parsed.data : null;
	};
}

function own(
	setting: Omit<NumberSetting, "inputMode" | "toText" | "parse">,
	schema: z.ZodType<number>,
): NumberSetting {
	return { ...setting, inputMode: "numeric", toText: String, parse: whole(schema) };
}

const MBIT_ERROR = "Enter a whole number from 1 to 10,000.";

export const NUMBER_SETTINGS: Record<NumberKey, NumberSetting> = {
	shutdownGraceSeconds: {
		label: "Disconnect grace",
		unit: "minutes",
		description: "How long a workspace keeps running after its last tab closes.",
		more: "How long a workspace keeps running after the student's last browser tab closes or loses its connection, so a reload or a Wi-Fi drop comes back to a running workspace. 0 keeps it running until it is stopped by hand.",
		meta: "Default 10 minutes. Per workspace too.",
		error: "Enter a number of minutes, 0 or more.",
		inputMode: "decimal",
		// Shown in minutes; the API keeps seconds (SPEC.md section 6.4).
		toText: graceMinutes,
		parse: parseGraceMinutes,
	},
	idleStopMinutes: shared("idleStopMinutes", {
		description: "Stops a workspace after this long with no activity. 0 turns it off.",
		more: "With no key press, click, file save or preview visit for this long, the student is asked “Still working?” and the workspace stops five minutes later, even with a tab open. 0 turns idle stop off.",
		meta: `Default 60 minutes; 10 to 1,440. ${PER_WORKSPACE}`,
	}),
	keepRunningMaxHours: shared("keepRunningMaxHours", {
		description: "The longest a student can choose Keep running. 0 turns it off.",
		more: "The longest a student can choose Keep running, for example while an agent works overnight. Neither timer applies until then. Lowering it shortens holds already set. 0 turns Keep running off.",
		meta: `Default 12 hours; up to 168. ${PER_WORKSPACE}`,
	}),
	guardWindowMinutes: shared("windowMinutes", {
		description:
			"CPU and memory use are averaged over this period before any rule acts.",
		meta: `Default 30 minutes; 5 to 240. ${PER_WORKSPACE}`,
	}),
	cpuGuardThresholdPercent: shared("cpuThresholdPercent", {
		description: "Average CPU use that counts as heavy. 100 turns slowing off.",
		more: "Average CPU use, as a share of the workspace's CPUs, that counts as heavy. A workspace above it for the whole measuring period is slowed. 100 turns slowing off.",
		meta: `Default 80%; 1 to 100. ${PER_WORKSPACE}`,
	}),
	cpuThrottleSharePercent: shared("throttleSharePercent", {
		description: "The share of its CPUs a slowed workspace keeps. 25 means a quarter.",
		meta: `Default 25%; 5 to 100. ${PER_WORKSPACE}`,
	}),
	cpuIdleLiftMinutes: own(
		{
			label: "Quiet time",
			unit: "minutes",
			description:
				"How long a slowed workspace stays quiet before it gets full speed back.",
			more: "A slowed workspace gets full speed back by itself once it stays quiet this long. Stopping and starting it also does, unless it is held.",
			meta: "Default 5 minutes; 1 to 60.",
			error: "Enter a whole number from 1 to 60.",
		},
		CpuIdleLiftMinutes,
	),
	cpuIdleLiftPercent: own(
		{
			label: "Quiet means under",
			unit: "%",
			description:
				"CPU use under this counts as quiet. 0 turns the automatic return off.",
			more: "CPU use under this share, and under half the slowed speed, counts as quiet. 0 turns the automatic return off.",
			meta: "Default 10%; up to 100.",
			error: "Enter 0 to turn the automatic return off, or a whole number up to 100.",
		},
		CpuIdleLiftPercent,
	),
	cpuThrottleHoldAfter: own(
		{
			label: "Slowdowns before a hold",
			unit: "slowdowns",
			description:
				"Slowdowns in the hold period before a workspace stays slowed. 0 turns holds off.",
			more: "After this many slowdowns within the hold period, the workspace stays slowed even through a restart. It still gets full speed back when it goes quiet or you lift it. 0 turns holds off.",
			meta: "Default 3; up to 10.",
			error: "Enter 0 to turn holds off, or a whole number up to 10.",
		},
		CpuThrottleHoldAfter,
	),
	cpuThrottleHoldHours: own(
		{
			label: "Hold period",
			unit: "hours",
			description: "The period the slowdowns are counted over.",
			meta: "Default 24 hours; 1 to 168.",
			error: "Enter a whole number from 1 to 168.",
		},
		CpuThrottleHoldHours,
	),
	memoryGuardThresholdPercent: shared("memoryThresholdPercent", {
		description: "Average memory use that flags a workspace. 100 turns flagging off.",
		more: "Average memory use, as a share of the workspace's memory limit, that flags it on the Health and Users tabs. Nothing is slowed. 100 turns flagging off.",
		meta: `Default 90%; 1 to 100. ${PER_WORKSPACE}`,
	}),
	networkGuardWindowMinutes: own(
		{
			label: "Averaging period",
			unit: "minutes",
			description:
				"Network use is averaged over this period before the guard acts, so a short burst such as an install does not count.",
			meta: "Default 15 minutes; 5 to 60.",
			error: "Enter a whole number from 5 to 60.",
		},
		NetworkGuardWindowMinutes,
	),
	networkGuardUpThresholdMbit: own(
		{
			label: "Heavy upload",
			unit: "Mbit/s",
			description:
				"Average upload that counts as heavy. A workspace above it for the whole period has its upload slowed.",
			more: "What a student's workspace sends out: git pushes, a seeded torrent, a shared preview. Only the upload is slowed; downloads carry on at full speed.",
			meta: "Default 5 Mbit/s; 1 to 10,000.",
			error: MBIT_ERROR,
		},
		LimitNetworkMbit,
	),
	networkGuardDownThresholdMbit: own(
		{
			label: "Heavy download",
			unit: "Mbit/s",
			description:
				"Average download that counts as heavy. A workspace above it for the whole period has its download slowed.",
			more: "Docker image pulls count too, whether cached or not, because the host cannot tell where traffic came from. A 15-minute period at the default will not trip on ordinary pulls.",
			meta: "Default 100 Mbit/s; 1 to 10,000.",
			error: MBIT_ERROR,
		},
		LimitNetworkMbit,
	),
	networkThrottleUpMbit: own(
		{
			label: "Upload while slowed",
			unit: "Mbit/s",
			description: "The upload speed a slowed workspace is held to.",
			more: "Must be lower than the heavy upload figure. Git, npm and the coding agent's requests stay usable at the default; a seed is cut to a trickle. An administrator's own cap for the workspace still applies if it is lower.",
			meta: "Default 2 Mbit/s; 1 to 10,000, below the heavy upload.",
			error: MBIT_ERROR,
		},
		LimitNetworkMbit,
	),
	networkThrottleDownMbit: own(
		{
			label: "Download while slowed",
			unit: "Mbit/s",
			description: "The download speed a slowed workspace is held to.",
			more: "Must be lower than the heavy download figure. An administrator's own cap for the workspace still applies if it is lower.",
			meta: "Default 10 Mbit/s; 1 to 10,000, below the heavy download.",
			error: MBIT_ERROR,
		},
		LimitNetworkMbit,
	),
	networkGuardLiftMinutes: own(
		{
			label: "Quiet period",
			unit: "minutes",
			description:
				"How long a slowed workspace must stay below half its slowed speed before it gets full speed back.",
			more: "Stopping the workspace also ends the slowdown, and an administrator can lift it at any time from the workspace's panel.",
			meta: "Default 15 minutes; 5 to 120.",
			error: "Enter a whole number from 5 to 120.",
		},
		NetworkGuardLiftMinutes,
	),
	workspaceCpu: own(
		{
			label: "CPUs",
			unit: "CPUs",
			description: "The most CPUs one workspace may use.",
			meta: `Default 2; 1 to 64, at most the host's CPUs. ${PER_WORKSPACE}`,
			error: "Enter a whole number from 1 to 64.",
		},
		LimitCpu,
	),
	workspaceMemoryMiB: own(
		{
			label: "Memory",
			unit: "MiB",
			description: "The most memory one workspace may use.",
			more: "Above this the kernel stops the workspace's largest process. 4,096 MiB is 4 GiB.",
			meta: `Default 4,096 MiB; 512 to 262,144. ${PER_WORKSPACE}`,
			error: "Enter a whole number of MiB from 512 to 262,144.",
		},
		LimitMemoryMiB,
	),
	workspaceProcesses: own(
		{
			label: "Processes",
			unit: "processes",
			description: "The most processes and threads one workspace may run.",
			meta: `Default 2,000; 500 to 32,768. ${PER_WORKSPACE}`,
			error: "Enter a whole number from 500 to 32,768.",
		},
		LimitProcesses,
	),
	workspaceNetworkUpMbit: own(
		{
			label: "Upload",
			unit: "Mbit/s",
			description: "The fastest one workspace may send.",
			more: "Previews a student shares count too. The network guard can slow a workspace further.",
			meta: `Default 10 Mbit/s; 1 to 10,000. ${PER_WORKSPACE}`,
			error: MBIT_ERROR,
		},
		LimitNetworkMbit,
	),
	workspaceNetworkDownMbit: own(
		{
			label: "Download",
			unit: "Mbit/s",
			description: "The fastest one workspace may receive.",
			more: "Cached Docker pulls count too. The network guard can slow a workspace further.",
			meta: `Default 200 Mbit/s; 1 to 10,000. ${PER_WORKSPACE}`,
			error: MBIT_ERROR,
		},
		LimitNetworkMbit,
	),
	workspaceHomeGiB: own(
		{
			label: "Home size",
			unit: "GiB",
			description:
				"The size of a new workspace's home volume. Existing workspaces keep theirs.",
			more: "Applies to workspaces created after you save. A workspace that already exists keeps its size; raise it from that workspace's Edit quotas on the Users tab. Home can only grow.",
			meta: "Default 25 GiB; 1 to 1,024. New workspaces only.",
			error: "Enter a whole number of GiB from 1 to 1,024.",
		},
		WorkspaceVolumeGiB,
	),
	workspaceDockerGiB: own(
		{
			label: "Docker size",
			unit: "GiB",
			description:
				"The size of a new workspace's Docker volume. Existing workspaces keep theirs.",
			more: "Applies to workspaces created after you save. A workspace that already exists keeps its size; raise it from that workspace's Edit quotas on the Users tab. Docker can only grow.",
			meta: "Default 20 GiB; 1 to 1,024. New workspaces only.",
			error: "Enter a whole number of GiB from 1 to 1,024.",
		},
		WorkspaceVolumeGiB,
	),
	studentRetentionMonths: own(
		{
			label: "Keep student data for",
			unit: "months",
			description:
				"How long after a student's last course closes, or they leave it, their data is deleted.",
			more: "The period starts when the student's last course is closed or they leave it, so a course closed about a month after it ends needs one month less. Students in an open course, staff and held accounts are never deleted.",
			meta: "Default 24 months; 1 to 120.",
			error: "Enter a whole number of months from 1 to 120.",
		},
		StudentRetentionMonths,
	),
};

/** A tick box in the same sections: what it is called and what it does. */
export const FLAG_SETTINGS: Record<FlagKey, { label: string; description: string }> = {
	networkGuardEnabled: {
		label: "Slow workspaces that use the network heavily",
		description:
			"Off stops the guard for every workspace, and lifts slowdowns the next time each workspace is checked. The numbers below stay saved.",
	},
};

/** A box's text as a whole number, or null while it holds something else. */
function wholeText(text: string | undefined): number | null {
	const trimmed = text?.trim() ?? "";
	return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/**
 * A slowed rate must be below the figure that trips it, or the workspace
 * would be slowed to a speed that still counts as heavy. The server refuses
 * it too; this puts the refusal at the field before anything is sent.
 */
export function networkRateErrors(
	value: (key: NumberKey) => string | undefined,
): Partial<Record<NumberKey, string>> {
	const errors: Partial<Record<NumberKey, string>> = {};
	const pairs = [
		["networkThrottleUpMbit", "networkGuardUpThresholdMbit", "upload"],
		["networkThrottleDownMbit", "networkGuardDownThresholdMbit", "download"],
	] as const;
	for (const [rateKey, thresholdKey, direction] of pairs) {
		const rate = wholeText(value(rateKey));
		const threshold = wholeText(value(thresholdKey));
		if (rate !== null && threshold !== null && rate >= threshold) {
			errors[rateKey] =
				`Enter a speed below the heavy ${direction} figure, which is ${threshold.toLocaleString("en-US")} Mbit/s.`;
		}
	}
	return errors;
}

/** The box the server's refusal of a throttle rate is about, or null for any other refusal. */
export function networkRefusalField(message: string): NumberKey | null {
	if (message.startsWith("The upload throttle rate")) return "networkThrottleUpMbit";
	if (message.startsWith("The download throttle rate"))
		return "networkThrottleDownMbit";
	return null;
}

/**
 * The Workspace limits box a server refusal is about. A refusal while the host
 * is unknown names no box, so it marks the first of CPUs and memory that this
 * save changed, the ones the API checks.
 */
export function limitsRefusalField(
	message: string,
	changed: readonly string[],
): NumberKey | null {
	const limit = hostLimitRefused(message);
	if (limit !== null) return limit === "cpu" ? "workspaceCpu" : "workspaceMemoryMiB";
	if (!hostUnknownRefused(message)) return null;
	return changed.includes("workspaceCpu")
		? "workspaceCpu"
		: changed.includes("workspaceMemoryMiB")
			? "workspaceMemoryMiB"
			: null;
}

/** A value with its unit: "80%", "1 hour", "45 minutes". */
export function withUnit(text: string, unit: string): string {
	if (unit === "%") return `${text}%`;
	return `${text} ${text === "1" ? unit.replace(/s$/, "") : unit}`;
}

/** The section's saved values as the boxes show them, in page order. */
export function savedTexts<K extends NumberKey>(
	keys: readonly K[],
	settings: Record<K, number> | undefined,
): Record<K, string> | undefined {
	if (!settings) return undefined;
	const texts = {} as Record<K, string>;
	for (const key of keys) texts[key] = NUMBER_SETTINGS[key].toText(settings[key]);
	return texts;
}

/** The section's saved tick boxes, to sit beside its saved texts. */
export function savedFlags<F extends FlagKey>(
	keys: readonly F[],
	settings: Record<F, boolean> | undefined,
): Record<F, boolean> | undefined {
	if (!settings) return undefined;
	const flags = {} as Record<F, boolean>;
	for (const key of keys) flags[key] = settings[key];
	return flags;
}

/** The body for the changed fields, or what to fix, by field. */
export function numberBody<K extends NumberKey>(
	changed: readonly K[],
	text: (key: K) => string,
): { body: Partial<Record<K, number>> } | { errors: Partial<Record<K, string>> } {
	const body: Partial<Record<K, number>> = {};
	const errors: Partial<Record<K, string>> = {};
	for (const key of changed) {
		const value = NUMBER_SETTINGS[key].parse(text(key));
		if (value === null) errors[key] = NUMBER_SETTINGS[key].error;
		else body[key] = value;
	}
	return Object.keys(errors).length > 0 ? { errors } : { body };
}
