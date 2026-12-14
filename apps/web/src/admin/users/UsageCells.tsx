import type { AdminWorkspaceSummary, UsageWindowMinutes } from "@portikus/contracts";
import { Tooltip } from "@portikus/ui";
import type { ReactNode } from "react";
import { networkCapsOf } from "../../monitor/MonitorPane.js";
import {
	cpuText,
	dashMeaning,
	networkText,
	storageText,
	USAGE_WINDOW_MINUTES,
	volumeParts,
	windowLabel,
	windowOf,
} from "./usageText.js";

/** A dash that a screen reader can say what it stands for. */
export function Dash({ meaning }: { meaning: string }) {
	return (
		<span role="img" aria-label={meaning}>
			—
		</span>
	);
}

const SHORTER = "Shorter window";

/**
 * A figure that opens its detail on hover and on keyboard focus (SPEC.md
 * section 25.8), so a screen reader hears the same words. The primary line is
 * the figure; the secondary line is the unit or the shorter-window marker.
 */
function Figure({
	primary,
	secondary,
	detail,
}: {
	primary: string;
	secondary?: string;
	detail: ReactNode;
}) {
	return (
		<Tooltip
			content={<span className="flex flex-col gap-0.5 text-left">{detail}</span>}
		>
			<button
				type="button"
				className="pk-cell-stack pk-focus-ring cursor-default rounded-sm bg-transparent p-0 text-left text-ink"
			>
				<span className="pk-cell-primary">{primary}</span>
				{secondary ? <span className="pk-cell-secondary">{secondary}</span> : null}
			</button>
		</Tooltip>
	);
}

/** All three windows, one per line, the cut-short ones marked. */
function windowLines(
	workspace: AdminWorkspaceSummary,
	text: (minutes: UsageWindowMinutes) => string | null,
): ReactNode {
	return USAGE_WINDOW_MINUTES.map((minutes) => {
		const window = windowOf(workspace, minutes);
		const figure = window ? text(minutes) : null;
		return (
			<span key={minutes}>
				{windowLabel(minutes)}: {figure ?? "not measured"}
				{window?.short ? ` (${SHORTER.toLowerCase()})` : ""}
			</span>
		);
	});
}

/** CPU as a percent of the workspace's limit, over the chosen window. */
export function CpuCell({
	workspace,
	minutes,
}: {
	workspace: AdminWorkspaceSummary | null;
	minutes: UsageWindowMinutes;
}) {
	const window = windowOf(workspace, minutes);
	if (!workspace || !window) return <Dash meaning={dashMeaning(workspace)} />;
	return (
		<Figure
			primary={cpuText(window)}
			secondary={window.short ? SHORTER : undefined}
			detail={
				<>
					<span className="font-semibold">Percent of the CPU limit</span>
					{windowLines(workspace, (m) => {
						const w = windowOf(workspace, m);
						return w ? cpuText(w) : null;
					})}
				</>
			}
		/>
	);
}

/** Download and upload in Mbit/s over the chosen window; the caps in force are in the hover. */
export function NetworkCell({
	workspace,
	minutes,
}: {
	workspace: AdminWorkspaceSummary | null;
	minutes: UsageWindowMinutes;
}) {
	const window = windowOf(workspace, minutes);
	const primary = window ? networkText(window) : null;
	if (!workspace || !window || !primary) {
		return <Dash meaning={dashMeaning(workspace)} />;
	}
	const caps = networkCapsOf(workspace);
	return (
		<Figure
			primary={primary}
			secondary={window.short ? `Mbit/s, ${SHORTER.toLowerCase()}` : "Mbit/s"}
			detail={
				<>
					<span className="font-semibold">Mbit/s, down and up</span>
					{windowLines(workspace, (m) => {
						const w = windowOf(workspace, m);
						return w ? networkText(w) : null;
					})}
					<span>
						{caps
							? `Caps in force: ${caps.downMbit.toLocaleString("en-US")} down, ${caps.upMbit.toLocaleString("en-US")} up`
							: "Caps in force: not known"}
					</span>
				</>
			}
		/>
	);
}

/** The student's disk use with the Docker share; the split by volume is in the hover. */
export function StorageCell({
	workspace,
}: {
	workspace: AdminWorkspaceSummary | null;
}) {
	const storage = workspace?.usage?.storage ?? null;
	if (!workspace || !storage) {
		return <Dash meaning={workspace ? "Not reported yet" : "No workspace"} />;
	}
	return (
		<Figure
			primary={storageText(storage)}
			detail={
				<>
					<span className="font-semibold">Disk pool use by volume</span>
					{volumeParts(storage).map((part) => (
						<span key={part.label}>
							{part.label}: {part.text}
						</span>
					))}
				</>
			}
		/>
	);
}
