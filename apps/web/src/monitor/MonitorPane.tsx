/**
 * The Monitor tab (SPEC.md §18.3): workspace CPU, memory, the home disk,
 * network rates, and the processes in the workspace. It refreshes once a second
 * while it is the selected tab. A student can stop their own processes, with
 * or without their children, lower their priority instead, and read a
 * process's full command line (SPEC.md §18.3).
 */
import type {
	NetworkThrottle,
	ProcessIdentity,
	UsageProcess,
	WorkspaceUsage,
} from "@portikus/contracts";
import {
	Button,
	Checkbox,
	ConfirmDialog,
	ConfirmDialogRoot,
	Icon,
	IconButton,
	Toggletip,
	useToast,
} from "@portikus/ui";
import { type FocusEvent, useEffect, useRef, useState } from "react";
import "./monitor.css";
import { useRightPaneState } from "../shell/rightPane.js";
import { sortAnnouncement, TableAnnouncement } from "../table/announce.js";
import { SortHeader } from "../table/SortHeader.js";
import { FullCommandButton, FullCommandText } from "./FullCommand.js";
import { formatBytes, formatCpu, formatRate } from "./format.js";
import { networkThrottleSummary } from "./networkThrottle.js";
import {
	compareProcesses,
	keepOrder,
	PROCESS_COLUMN_LABELS,
	type ProcessColumn,
	type ProcessSort,
} from "./sort.js";
import {
	childProcesses,
	lowerPriority,
	priorityErrorText,
	refusedText,
	stopErrorText,
	stopProcess,
	stopProcessTree,
} from "./stop.js";
import { descendantsOf } from "./tree.js";
import { cpuLoad, type LoadLevel, loadLevel, useWorkspaceUsage } from "./usage.js";

/**
 * A workspace's upload and download caps in Mbit/s, null where unknown, and
 * the network guard's throttle (SPEC.md section 19.4).
 */
export interface NetworkCaps {
	upMbit: number | null;
	downMbit: number | null;
	/** Set while the network guard has slowed the workspace (ADR 0089). */
	throttle?: NetworkThrottle | null;
}

/** The caps and throttle from a Workspace view; each cap is null when unknown. */
export function networkCapsOf(
	workspace:
		| {
				networkUpMbit: number | null;
				networkDownMbit: number | null;
				networkThrottle?: NetworkThrottle | null;
		  }
		| undefined,
): NetworkCaps | null {
	if (!workspace) return null;
	return {
		upMbit: workspace.networkUpMbit,
		downMbit: workspace.networkDownMbit,
		throttle: workspace.networkThrottle ?? null,
	};
}

export function MonitorPane({
	workspaceId,
	networkCaps = null,
}: {
	workspaceId: string;
	/** The workspace's bandwidth caps; null hides the line (SPEC.md section 19.4). */
	networkCaps?: NetworkCaps | null;
}) {
	const query = useWorkspaceUsage(workspaceId, true);
	const usage = query.data;
	return (
		<>
			<div className="pk-pane-head pk-pane-head--actions">
				<h2 className="sr-only" data-testid="monitor-title">
					Monitor
				</h2>
			</div>
			<div className="pk-pane-body pk-monitor" data-testid="monitor">
				{usage ? (
					<Figures workspaceId={workspaceId} usage={usage} networkCaps={networkCaps} />
				) : (
					<p className="pk-hint" data-testid="monitor-status">
						{query.isError ? "Usage could not be read." : "Reading usage…"}
					</p>
				)}
			</div>
		</>
	);
}

/** One process, named by its PID and start ticks, as the stop route wants it. */
function processKey(process: UsageProcess): string {
	return `${process.pid}:${process.startTicks}`;
}

interface Stopping {
	process: UsageProcess;
	/** The descendants the sample showed when the dialog opened. */
	children: UsageProcess[];
	/** "Also stop its child processes" is ticked. */
	withChildren: boolean;
	/** True once a plain stop left the process running, so Force stop is offered. */
	stillRunning: boolean;
	/** The tree's survivors of a plain stop, which a Force stop names. */
	remaining: ProcessIdentity[] | null;
	/** Protected members the first press left alone, told once the tree has stopped. */
	refused: number;
	error: string | null;
	pending: boolean;
}

function startStopping(process: UsageProcess, children: UsageProcess[]): Stopping {
	return {
		process,
		children,
		withChildren: false,
		stillRunning: false,
		remaining: null,
		refused: 0,
		error: null,
		pending: false,
	};
}

/** The processes a stop with children reaches, or null for a single stop. */
function treeOf(stopping: Stopping): UsageProcess[] | null {
	return stopping.withChildren ? stopping.children : null;
}

function Figures({
	workspaceId,
	usage,
	networkCaps,
}: {
	workspaceId: string;
	usage: WorkspaceUsage;
	networkCaps: NetworkCaps | null;
}) {
	const { monitorSort: sort, setMonitorSort } = useRightPaneState();
	// The sort lives in the right pane, so a notice can open Monitor sorted; only a press is spoken.
	const [sortSpoken, setSortSpoken] = useState("");
	const [stopping, setStopping] = useState<Stopping | null>(null);
	const toast = useToast();
	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	// Hidden at once, so the row does not linger until the next sample.
	const [stopped, setStopped] = useState<Set<string>>(() => new Set());
	const [announcement, setAnnouncement] = useState("");
	const [focusHeading, setFocusHeading] = useState(false);
	const headingRef = useRef<HTMLHeadingElement>(null);
	// The row that holds focus, and the order shown while focus is in the list.
	const focusedKey = useRef<string | null>(null);
	const heldOrder = useRef<string[] | null>(null);
	const [focusInList, setFocusInList] = useState(false);

	const shown = usage.processes.filter((process) => !stopped.has(processKey(process)));
	const sorted = shown.sort((left, right) => compareProcesses(left, right, sort));
	const processes =
		focusInList && heldOrder.current
			? keepOrder(sorted, heldOrder.current, processKey)
			: sorted;
	heldOrder.current = focusInList ? processes.map(processKey) : null;

	// A sample can take away the row that held focus (it exited, or was
	// stopped elsewhere); focus then goes to the heading, not the page.
	useEffect(() => {
		const key = focusedKey.current;
		if (key === null || stopping) return;
		if (processes.some((process) => processKey(process) === key)) return;
		const active = document.activeElement;
		if (active && active !== document.body) return;
		focusedKey.current = null;
		setFocusInList(false);
		headingRef.current?.focus();
	});

	function onListFocus(event: FocusEvent<HTMLTableSectionElement>) {
		const row = (event.target as HTMLElement).closest("tr[data-key]");
		focusedKey.current = row?.getAttribute("data-key") ?? null;
		setFocusInList(true);
	}

	function onListBlur(event: FocusEvent<HTMLTableSectionElement>) {
		const next = event.relatedTarget as Node | null;
		if (next && event.currentTarget.contains(next)) return;
		// A removed row blurs with nothing next; the effect above handles that.
		if (!next && !(event.target as HTMLElement).isConnected) return;
		focusedKey.current = null;
		setFocusInList(false);
	}

	// The Stop button that had focus has gone with its row, so focus moves to
	// the list's heading rather than falling to the page.
	useEffect(() => {
		if (!focusHeading) return;
		setFocusHeading(false);
		headingRef.current?.focus();
	}, [focusHeading]);

	function setSort(next: ProcessSort) {
		setMonitorSort(next);
		setSortSpoken(sortAnnouncement(PROCESS_COLUMN_LABELS[next.column], next.direction));
	}

	function close() {
		const current = stopping?.process;
		setStopping(null);
		if (!current) return;
		if (processes.some((row) => processKey(row) === processKey(current))) {
			// Focus goes back to its Stop button; if a later sample takes the
			// row away ("already stopped"), the effect above moves it on.
			focusedKey.current = processKey(current);
		} else {
			setFocusHeading(true);
		}
	}

	async function confirm(current: Stopping) {
		const { process } = current;
		const tree = treeOf(current);
		const force = current.stillRunning;
		setStopping({ ...current, pending: true, error: null });
		try {
			let exited: boolean;
			let remaining: ProcessIdentity[] | null = null;
			let refused = current.refused;
			if (tree) {
				const answer = await stopProcessTree(
					workspaceId,
					process.pid,
					process.startTicks,
					force,
					current.remaining,
				);
				({ exited, remaining } = answer);
				refused += answer.refused;
			} else {
				({ exited } = await stopProcess(
					workspaceId,
					process.pid,
					process.startTicks,
					force,
				));
			}
			if (!exited) {
				setStopping({
					...current,
					stillRunning: true,
					remaining,
					refused,
					pending: false,
				});
				return;
			}
			// A protected child was left running by the agent, so its row stays.
			const gone = [process, ...(tree ?? []).filter((one) => one.stoppable)].map(
				processKey,
			);
			setStopped((previous) => new Set([...previous, ...gone]));
			const name = `${process.command} (PID ${process.pid})`;
			setAnnouncement(
				tree
					? `${name} and its children stopped.${refusedText(refused)}`
					: `${name} stopped.`,
			);
			setStopping(null);
			setFocusHeading(true);
		} catch (error) {
			setStopping({ ...current, pending: false, error: stopErrorText(error) });
		}
	}

	// A toast, so the outcome is seen as well as heard; the row does not change.
	async function lower(process: UsageProcess) {
		const name = `${process.command} (PID ${process.pid})`;
		try {
			const { lowered, refused } = await lowerPriority(
				workspaceId,
				process.pid,
				process.startTicks,
			);
			toast.show(
				lowered === 0
					? {
							tone: "neutral",
							title: `${name} already runs at the lowest priority.${refusedText(refused)}`,
						}
					: {
							tone: "success",
							title: `Lowered the priority of ${name}.`,
							children: `${lowered === 1 ? "1 process now runs" : `${lowered} processes now run`} after everything else.${refusedText(refused)}`,
						},
			);
		} catch (error) {
			toast.show({ tone: "danger", title: priorityErrorText(error) });
		}
	}

	function toggleExpanded(key: string) {
		setExpanded((previous) => {
			const next = new Set(previous);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}

	return (
		<>
			<dl className="pk-monitor-stats">
				<dt>CPU</dt>
				<dd data-testid="monitor-cpu">{formatCpu(usage.cpuPercent)}</dd>
				<dt>Memory</dt>
				<dd data-testid="monitor-memory">
					<span>{formatBytes(usage.memory.usedBytes)}</span> /{" "}
					<span>{formatBytes(usage.memory.totalBytes)}</span>
				</dd>
				<dt>Disk</dt>
				<dd data-testid="monitor-disk">
					<span>{formatBytes(usage.disk.usedBytes)}</span> /{" "}
					<span>{formatBytes(usage.disk.totalBytes)}</span>
				</dd>
				{networkCaps !== null &&
				(networkCaps.upMbit !== null || networkCaps.downMbit !== null) ? (
					<>
						<dt>Network</dt>
						<dd data-testid="monitor-network-limit">
							up to{" "}
							{networkCaps.upMbit === null ? null : (
								<>
									<span>{networkCaps.upMbit.toLocaleString("en-US")} Mbit/s</span> up
								</>
							)}
							{networkCaps.upMbit !== null && networkCaps.downMbit !== null
								? ", "
								: null}
							{networkCaps.downMbit === null ? null : (
								<>
									<span>{networkCaps.downMbit.toLocaleString("en-US")} Mbit/s</span>{" "}
									down
								</>
							)}
						</dd>
					</>
				) : null}
				{networkCaps?.throttle ? (
					<>
						<dt>Guard</dt>
						<dd className="pk-monitor-slowed" data-testid="monitor-network-throttle">
							{networkThrottleSummary(networkCaps.throttle)}
						</dd>
					</>
				) : null}
				<dt>Receive</dt>
				<dd data-testid="monitor-receive">
					{formatRate(usage.network.receiveBytesPerSecond)}
				</dd>
				<dt>Transmit</dt>
				<dd data-testid="monitor-transmit">
					{formatRate(usage.network.transmitBytesPerSecond)}
				</dd>
			</dl>
			<div className="pk-monitor-heading-row">
				<h3
					className="pk-monitor-heading"
					ref={headingRef}
					tabIndex={-1}
					data-testid="monitor-processes-heading"
				>
					Processes
				</h3>
				<Toggletip label="Processes">
					Programs running in your workspace, busiest first. Stop ends a program you
					started, and can end the programs it started too. It can instead lower the
					program's priority, so it runs after everything else; that cannot be undone
					while it runs. System processes cannot be stopped here.
				</Toggletip>
			</div>
			{/* Always mounted, so a finished stop is announced (SPEC.md §25.8). */}
			<span role="status" className="sr-only" data-testid="monitor-stop-announce">
				{announcement}
			</span>
			<TableAnnouncement text={sortSpoken} testId="monitor-sort-announce" />
			<table className="pk-monitor-procs" data-testid="monitor-processes">
				<thead>
					<tr>
						<ProcessHeader
							column="pid"
							sort={sort}
							onSort={setSort}
							className="pk-monitor-pid"
						/>
						<ProcessHeader column="cpu" sort={sort} onSort={setSort} />
						<ProcessHeader
							column="memory"
							sort={sort}
							onSort={setSort}
							className="pk-monitor-mem"
						/>
						<ProcessHeader column="command" sort={sort} onSort={setSort} />
						<th scope="col">
							<span className="sr-only">Actions</span>
						</th>
					</tr>
				</thead>
				<tbody onFocus={onListFocus} onBlur={onListBlur}>
					{processes.length === 0 ? (
						<tr>
							<td colSpan={5}>No processes</td>
						</tr>
					) : (
						processes.map((process) => (
							<ProcessRow
								key={processKey(process)}
								process={process}
								memoryLimit={usage.memory.totalBytes}
								expanded={expanded.has(processKey(process))}
								onToggle={() => toggleExpanded(processKey(process))}
								onStop={() =>
									setStopping(startStopping(process, descendantsOf(process, shown)))
								}
							/>
						))
					)}
				</tbody>
			</table>
			{/* jscpd:ignore-start -- the admin and student stop dialogs show different processes */}
			{stopping ? (
				<ConfirmDialogRoot open onOpenChange={(open) => !open && close()}>
					<ConfirmDialog
						testId="dialog-stop-process"
						title={`Stop ${stopping.process.command}?`}
						description={<StopDescription stopping={stopping} />}
						confirmLabel={stopping.stillRunning ? "Force stop" : "Stop"}
						pending={stopping.pending}
						onCancel={close}
						onConfirm={() => {
							if (!stopping.pending) void confirm(stopping);
						}}
					>
						{/* Choices for the first press only; Force stop ends what the first left. */}
						{stopping.stillRunning ? null : (
							<StopChoices
								stopping={stopping}
								onWithChildren={(withChildren) =>
									setStopping({ ...stopping, withChildren })
								}
								onLowerPriority={() => {
									close();
									void lower(stopping.process);
								}}
							/>
						)}
					</ConfirmDialog>
				</ConfirmDialogRoot>
			) : null}
			{/* jscpd:ignore-end */}
		</>
	);
}

function StopChoices({
	stopping,
	onWithChildren,
	onLowerPriority,
}: {
	stopping: Stopping;
	onWithChildren: (withChildren: boolean) => void;
	onLowerPriority: () => void;
}) {
	const count = stopping.children.length;
	return (
		<div className="pk-monitor-dialog-choices">
			{count > 0 ? (
				<Checkbox
					label={`Also stop its ${childProcesses(count)}`}
					checked={stopping.withChildren}
					ariaDisabled={stopping.pending}
					onChange={(event) => {
						if (!stopping.pending) onWithChildren(event.target.checked);
					}}
				/>
			) : null}
			<Button
				size="sm"
				variant="quiet"
				data-testid="stop-process-lower-priority"
				aria-disabled={stopping.pending || undefined}
				onClick={() => {
					if (!stopping.pending) onLowerPriority();
				}}
			>
				Lower its priority instead
			</Button>
		</div>
	);
}

function StopDescription({ stopping }: { stopping: Stopping }) {
	const tree = treeOf(stopping);
	return (
		<>
			{/* A live region inside the dialog, so the outcome is heard where focus is. */}
			<span
				role="status"
				className="pk-monitor-dialog-line"
				data-testid="stop-process-status"
			>
				{stopping.error ?? (stopping.stillRunning ? stillRunningText(stopping) : "")}
			</span>
			<span className="pk-monitor-dialog-line">
				{tree ? treeLine(stopping, tree.length) : singleLine(stopping)}
			</span>
		</>
	);
}

function stillRunningText(stopping: Stopping): string {
	if (!treeOf(stopping)) return `${stopping.process.command} is still running.`;
	const count = stopping.remaining?.length ?? 0;
	return count === 1
		? "1 process is still running."
		: `${count} processes are still running.`;
}

function singleLine({ process, stillRunning }: Stopping): string {
	return stillRunning
		? `Force stop ends PID ${process.pid} at once, without letting it clean up.`
		: `PID ${process.pid} is asked to stop.`;
}

function treeLine({ process, stillRunning }: Stopping, children: number): string {
	return stillRunning
		? "Force stop ends them at once, without letting them clean up."
		: `PID ${process.pid} and its ${childProcesses(children)} are asked to stop.`;
}

const LOAD_WORDS: Record<Exclude<LoadLevel, "normal">, string> = {
	high: "high",
	"near-limit": "near limit",
};

/**
 * A heavy figure turns amber or red and bold, and says so in words. Near the
 * limit also carries the alert icon, so it differs from high by more than
 * colour on screen (SPEC.md §25.8).
 */
function LoadCell({
	level,
	className,
	children,
}: {
	level: LoadLevel;
	className?: string;
	children: string;
}) {
	return (
		<td className={className} data-load={level === "normal" ? undefined : level}>
			{level === "near-limit" ? (
				<span className="pk-monitor-load-icon" aria-hidden="true">
					<Icon name="alert" size="sm" />
				</span>
			) : null}
			{children}
			{level === "normal" ? null : (
				<span className="sr-only"> ({LOAD_WORDS[level]})</span>
			)}
		</td>
	);
}

function ProcessRow({
	process,
	memoryLimit,
	expanded,
	onToggle,
	onStop,
}: {
	process: UsageProcess;
	memoryLimit: number;
	expanded: boolean;
	onToggle: () => void;
	onStop: () => void;
}) {
	const detailId = `monitor-command-${process.pid}`;
	return (
		<>
			<tr
				data-testid={`monitor-process-${process.pid}`}
				data-key={`${process.pid}:${process.startTicks}`}
			>
				<td className="pk-monitor-pid">{process.pid}</td>
				<LoadCell level={cpuLoad(process.cpuPercent)}>
					{formatCpu(process.cpuPercent)}
				</LoadCell>
				<LoadCell
					className="pk-monitor-mem"
					level={loadLevel(process.residentBytes, memoryLimit)}
				>
					{formatBytes(process.residentBytes)}
				</LoadCell>
				<td className="pk-monitor-command" title={process.command}>
					{process.command}
				</td>
				<td className="pk-monitor-actions">
					<div className="pk-action-slots">
						<span className="pk-action-slot">
							{process.commandLine !== null ? (
								<FullCommandButton
									subject={`PID ${process.pid}`}
									expanded={expanded}
									detailId={detailId}
									testId={`monitor-show-command-${process.pid}`}
									onToggle={onToggle}
								/>
							) : null}
						</span>
						<span className="pk-action-slot">
							{process.stoppable ? (
								<IconButton
									icon="stop"
									size="sm"
									className="pk-iconbtn-danger"
									label={`Stop ${process.command} (PID ${process.pid})`}
									aria-haspopup="dialog"
									data-testid={`monitor-stop-${process.pid}`}
									onClick={onStop}
								/>
							) : null}
						</span>
					</div>
				</td>
			</tr>
			{expanded && process.commandLine !== null ? (
				<tr className="pk-monitor-cmdline-row">
					<td colSpan={5}>
						<FullCommandText id={detailId} commandLine={process.commandLine} />
					</td>
				</tr>
			) : null}
		</>
	);
}

/** CPU and memory sort busiest first on the first press, as the table opens. */
function ProcessHeader({
	column,
	sort,
	onSort,
	className,
}: {
	column: ProcessColumn;
	sort: ProcessSort;
	onSort: (next: ProcessSort) => void;
	className?: string;
}) {
	return (
		<SortHeader
			column={column}
			label={PROCESS_COLUMN_LABELS[column]}
			sort={sort}
			onSort={onSort}
			first={column === "cpu" || column === "memory" ? "descending" : "ascending"}
			className={className}
		/>
	);
}
