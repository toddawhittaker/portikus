import type {
	AdminWorkspaceDetail,
	CpuThrottle,
	EffectiveGuard,
	GuardConfig,
	MemoryFlag,
	NetworkThrottle,
} from "@portikus/contracts";
import { Button, Icon, useToast } from "@portikus/ui";
import { useRef, useState } from "react";
import { errorText } from "../../api/request.js";
import {
	directionAt,
	directionWindow,
	throttledSince,
} from "../../monitor/networkThrottle.js";
import { shortTime } from "../../text.js";
import { GuardDialog } from "../GuardDialog.js";
import { useGuardClear, usePlatformSettings, useUpdateGuard } from "../queries.js";
import { PANEL_HELP, SECTION_HEADING, TipTerm } from "./shared.js";

/** What the toast says once an action has worked, naming which throttle went. */
const LIFTED_TITLE = {
	"lift-throttle": "CPU throttle lifted",
	"lift-network-throttle": "Network throttle lifted",
	"clear-memory-flag": "Memory flag cleared",
} as const;

/** "Throttled since Sep 25, 14:02: …", or "Normal" (ADR 0032). */
export function throttleText(throttle: CpuThrottle | null): string {
	if (!throttle) return "Normal";
	return `Throttled since ${shortTime(throttle.at)}. It averaged ${Math.round(
		throttle.averagePercent,
	)}% over ${throttle.windowMinutes} minutes, above ${throttle.thresholdPercent}%, and now gets ${throttle.sharePercent}% of its CPU.`;
}

/** One direction of a network throttle: "Upload since Sep 25, 14:02 averaged 7 Mbit/s over 15 minutes, above 5, and is held to 2." */
function directionText(
	name: string,
	throttle: NetworkThrottle,
	direction: NonNullable<NetworkThrottle["up"]>,
): string {
	return `${name} since ${shortTime(directionAt(throttle, direction))} averaged ${Math.round(direction.averageMbit * 10) / 10} Mbit/s over ${directionWindow(throttle, direction)} minutes, above ${direction.thresholdMbit} Mbit/s, and is held to ${direction.rateMbit} Mbit/s.`;
}

/** "Throttled (network) since Sep 25, 14:02. Upload averaged …", or "Normal" (ADR 0089). */
export function networkThrottleText(throttle: NetworkThrottle | null): string {
	if (!throttle) return "Normal";
	const parts = [
		throttle.up ? directionText("Upload", throttle, throttle.up) : null,
		throttle.down ? directionText("Download", throttle, throttle.down) : null,
	].filter((part) => part !== null);
	return `Throttled (network) since ${shortTime(throttledSince(throttle))}. ${parts.join(" ")}`;
}

export function memoryFlagText(flag: MemoryFlag | null): string {
	if (!flag) return "Normal";
	return `High since ${shortTime(flag.at)}. It averaged ${Math.round(
		flag.averagePercent,
	)}% over ${flag.windowMinutes} minutes, above ${flag.thresholdPercent}%.`;
}

/**
 * The limits this workspace runs with, marking the ones it overrides, and the
 * owner's Keep running hold while it lasts, since it holds idle stop off.
 */
export function effectiveGuardText(
	guard: EffectiveGuard,
	config: GuardConfig | null,
	keepRunningUntil: string | null = null,
	now = Date.now(),
): string[] {
	const mark = (key: keyof EffectiveGuard) =>
		config?.[key] === undefined ? "" : " (override)";
	return [
		`CPU above ${guard.cpuThresholdPercent}%${mark("cpuThresholdPercent")} for ${guard.windowMinutes} minutes${mark("windowMinutes")} is slowed to ${guard.throttleSharePercent}%${mark("throttleSharePercent")}.`,
		`Memory above ${guard.memoryThresholdPercent}%${mark("memoryThresholdPercent")} is flagged.`,
		guard.idleStopMinutes === 0
			? `Never stopped for inactivity${mark("idleStopMinutes")}.`
			: `Stopped after ${guard.idleStopMinutes} minutes without activity${mark("idleStopMinutes")}.`,
		...(keepRunningUntil && Date.parse(keepRunningUntil) > now
			? [`Kept running by its owner until ${shortTime(keepRunningUntil)}.`]
			: []),
	];
}

/** Throttle and memory flag, the guard's values and the last input (ADR 0032, SPEC.md §20.1). */
export function GuardSection({
	detail,
	ownerName,
}: {
	detail: AdminWorkspaceDetail;
	ownerName: string;
}) {
	const { workspace, cpuThrottle, memoryFlag } = detail;
	const networkThrottle = workspace.networkThrottle;
	// With two throttles to lift, each button says which.
	const bothThrottled = cpuThrottle !== null && networkThrottle !== null;
	const toast = useToast();
	const clear = useGuardClear();
	const update = useUpdateGuard();
	const settings = usePlatformSettings();
	const [editing, setEditing] = useState(false);
	const headingRef = useRef<HTMLHeadingElement>(null);
	const site = settings.data
		? {
				cpuThresholdPercent: settings.data.cpuGuardThresholdPercent,
				memoryThresholdPercent: settings.data.memoryGuardThresholdPercent,
				windowMinutes: settings.data.guardWindowMinutes,
				throttleSharePercent: settings.data.cpuThrottleSharePercent,
				idleStopMinutes: settings.data.idleStopMinutes,
				keepRunningMaxHours: settings.data.keepRunningMaxHours,
			}
		: null;

	function run(
		action: "lift-throttle" | "lift-network-throttle" | "clear-memory-flag",
	) {
		if (clear.isPending) return;
		clear.mutate(
			{ workspaceId: workspace.id, action },
			{
				onSuccess: () => {
					toast.show({
						tone: "success",
						title: LIFTED_TITLE[action],
					});
					// The button goes with the state, so focus moves to the heading.
					headingRef.current?.focus();
				},
				onError: (error) =>
					toast.show({
						tone: "danger",
						title:
							action === "clear-memory-flag"
								? "Could not clear the memory flag"
								: "Could not lift the throttle",
						children: errorText(error),
					}),
			},
		);
	}

	return (
		<section aria-labelledby="detail-guard" className="pk-detail-section">
			<h4
				id="detail-guard"
				ref={headingRef}
				tabIndex={-1}
				className={`${SECTION_HEADING} pk-focus-ring`}
			>
				Resource guard
			</h4>
			<dl className="pk-dl">
				<TipTerm label="CPU throttle" tip={PANEL_HELP.cpu}>
					CPU
				</TipTerm>
				<dd
					className={cpuThrottle ? "pk-guard-flag" : undefined}
					data-testid="detail-guard-cpu"
				>
					{cpuThrottle ? (
						<Icon name="alert" size="sm" className="text-status-warning" />
					) : null}
					{throttleText(cpuThrottle)}
				</dd>
				<TipTerm label="Network throttle" tip={PANEL_HELP.network}>
					Network
				</TipTerm>
				<dd
					className={networkThrottle ? "pk-guard-flag" : undefined}
					data-testid="detail-guard-network"
				>
					{networkThrottle ? (
						<Icon name="alert" size="sm" className="text-status-warning" />
					) : null}
					{networkThrottleText(networkThrottle)}
				</dd>
				<TipTerm label="High memory" tip={PANEL_HELP.memory}>
					Memory
				</TipTerm>
				<dd
					className={memoryFlag ? "pk-guard-flag" : undefined}
					data-testid="detail-guard-memory"
				>
					{memoryFlag ? (
						<Icon name="alert" size="sm" className="text-status-warning" />
					) : null}
					{memoryFlagText(memoryFlag)}
				</dd>
				<TipTerm label="Last input" tip={PANEL_HELP.lastInput}>
					Last input (idle stop)
				</TipTerm>
				<dd data-testid="detail-last-activity">
					{workspace.lastActivityAt ? (
						<time dateTime={workspace.lastActivityAt}>
							{shortTime(workspace.lastActivityAt)}
						</time>
					) : (
						"None recorded"
					)}
				</dd>
			</dl>
			<ul
				className="pk-text-compact m-0 flex list-none flex-col gap-0.5 p-0"
				data-testid="detail-guard-limits"
			>
				{effectiveGuardText(
					detail.effectiveGuard,
					detail.guardConfig,
					workspace.keepRunningUntil,
				).map((line) => (
					<li key={line}>{line}</li>
				))}
			</ul>
			<div className="pk-actions">
				{cpuThrottle ? (
					<Button
						size="sm"
						variant="primary"
						data-testid="detail-lift-throttle"
						aria-label={`Lift ${bothThrottled ? "CPU " : ""}throttle on ${ownerName}'s workspace`}
						loading={clear.isPending && clear.variables?.action === "lift-throttle"}
						onClick={() => run("lift-throttle")}
					>
						{bothThrottled ? "Lift CPU throttle" : "Lift throttle"}
					</Button>
				) : null}
				{networkThrottle ? (
					<Button
						size="sm"
						variant="primary"
						data-testid="detail-lift-network-throttle"
						aria-label={`Lift ${bothThrottled ? "network " : ""}throttle on ${ownerName}'s workspace`}
						loading={
							clear.isPending && clear.variables?.action === "lift-network-throttle"
						}
						onClick={() => run("lift-network-throttle")}
					>
						{bothThrottled ? "Lift network throttle" : "Lift throttle"}
					</Button>
				) : null}
				{memoryFlag ? (
					<Button
						size="sm"
						data-testid="detail-clear-memory-flag"
						aria-label={`Clear memory flag on ${ownerName}'s workspace`}
						loading={clear.isPending && clear.variables?.action === "clear-memory-flag"}
						onClick={() => run("clear-memory-flag")}
					>
						Clear memory flag
					</Button>
				) : null}
				<Button
					size="sm"
					data-testid="detail-guard-edit"
					aria-label={`Guard settings for ${ownerName}'s workspace`}
					aria-haspopup="dialog"
					onClick={() => setEditing(true)}
				>
					Guard settings
				</Button>
			</div>
			{editing ? (
				<GuardDialog
					open
					onOpenChange={(open) => {
						if (!open) {
							update.reset();
							setEditing(false);
						}
					}}
					current={detail.guardConfig}
					defaults={site}
					ownerName={ownerName}
					pending={update.isPending}
					serverError={update.error ? errorText(update.error) : null}
					onSave={(body) =>
						update.mutate(
							{ workspaceId: workspace.id, body },
							{
								onSuccess: () => {
									toast.show({ tone: "success", title: "Guard settings saved" });
									setEditing(false);
								},
							},
						)
					}
				/>
			) : null}
		</section>
	);
}
