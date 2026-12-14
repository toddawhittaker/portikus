import {
	type AdminWorkspaceSummary,
	USAGE_WINDOW_MINUTES,
	type UsageWindowMinutes,
} from "@portikus/contracts";
import { Tooltip } from "@portikus/ui";
import type { ReactNode } from "react";
import { networkCapsOf } from "../../monitor/MonitorPane.js";
import {
	cpuText,
	dashMeaning,
	networkText,
	storageText,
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
 * A figure with detail for the pointer. The detail is decorative: the cell
 * stays plain text with no tab stop, so a screen reader reads each figure once
 * and the table is not a column of buttons (SPEC.md section 25.8). The primary
 * line is the figure; the secondary line is the unit or the shorter-window marker.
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
		<Tooltip decorative content={detail}>
			<span className="pk-cell-stack cursor-default">
				<span className="pk-cell-primary text-ink">{primary}</span>
				{secondary ? <span className="pk-cell-secondary">{secondary}</span> : null}
			</span>
		</Tooltip>
	);
}

/** A tooltip body: a heading, then one item per line so no two figures run together. */
function Detail({ heading, items }: { heading: string; items: string[] }) {
	return (
		<span className="flex flex-col gap-0.5 text-left">
			<span className="font-semibold">{heading}</span>
			<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
				{items.map((item) => (
					<li key={item}>{item}</li>
				))}
			</ul>
		</span>
	);
}

/** All three windows, the cut-short ones marked. */
function windowItems(
	workspace: AdminWorkspaceSummary,
	text: (minutes: UsageWindowMinutes) => string | null,
): string[] {
	return USAGE_WINDOW_MINUTES.map((minutes) => {
		const window = windowOf(workspace, minutes);
		const figure = window ? text(minutes) : null;
		const marker = window?.short ? ` (${SHORTER.toLowerCase()})` : "";
		return `${windowLabel(minutes)}: ${figure ?? "not measured"}${marker}`;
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
				<Detail
					heading="Percent of the CPU limit"
					items={windowItems(workspace, (m) => {
						const w = windowOf(workspace, m);
						return w ? cpuText(w) : null;
					})}
				/>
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
				<Detail
					heading="Mbit/s, down and up"
					items={[
						...windowItems(workspace, (m) => {
							const w = windowOf(workspace, m);
							return w ? networkText(w) : null;
						}),
						caps
							? `Caps in force: ${caps.downMbit.toLocaleString("en-US")} down, ${caps.upMbit.toLocaleString("en-US")} up`
							: "Caps in force: not known",
					]}
				/>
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
				<Detail
					heading="Disk pool use by volume"
					items={volumeParts(storage).map((part) => `${part.label}: ${part.text}`)}
				/>
			}
		/>
	);
}
