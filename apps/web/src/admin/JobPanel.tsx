import { Badge } from "@portikus/ui";
import { type QueryKey, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { DiagnoseButton } from "../assistant/DiagnoseButton.js";
import { longTime } from "./backups/model.js";
import { JobLog } from "./JobLog.js";

/** A queued or running root job is polled every two seconds (docs/SPEC.md section 22.4). */
export const JOB_POLL_MS = 2000;

export function isActive(state: string | undefined): boolean {
	return state === "queued" || state === "running";
}

/** The states a root job moves through; the seed job is never refused. */
export type JobStateName = "queued" | "running" | "succeeded" | "failed" | "refused";

/** What each job state reads as, on every admin tab with a "Latest job" panel. */
export const JOB_STATE_LABEL: Record<JobStateName, string> = {
	queued: "Waiting to start",
	running: "Running",
	succeeded: "Finished",
	failed: "Failed",
	refused: "Refused",
};

/** How a job's state reads: a failed or refused job is an error, a succeeded one quiet text. */
function JobState({ state }: { state: JobStateName }) {
	const label = JOB_STATE_LABEL[state];
	if (state === "succeeded")
		return <span className="pk-quiet-ok font-medium">{label}</span>;
	const failed = state === "failed" || state === "refused";
	return <Badge tone={failed ? "danger" : "info"}>{label}</Badge>;
}

/**
 * One job's status and its log, polled while it is active. Until the first
 * answer arrives, `pageState` (the job's state on the page) decides the
 * polling, so a first failed fetch does not freeze a job that is still running.
 */
export function useJobDetail<T>({
	queryKey,
	queryFn,
	stateOf,
	pageState,
	enabled = true,
}: {
	queryKey: QueryKey;
	queryFn: () => Promise<T>;
	stateOf: (data: T) => string | undefined;
	pageState: string | undefined;
	enabled?: boolean;
}) {
	return useQuery({
		queryKey,
		queryFn,
		enabled,
		refetchInterval: (query) =>
			isActive(query.state.data ? stateOf(query.state.data) : pageState)
				? JOB_POLL_MS
				: false,
	});
}

/** The rows of a "Latest job" panel; its heading and frame belong to the caller. */
export function JobPanel({
	prefix,
	state,
	step,
	message,
	messageLabel,
	kind,
	wrapKind = false,
	statusRegion = false,
	times,
	rows,
	diagnose,
	log,
	listTestId,
	children,
}: {
	/** Roots the test ids: `${prefix}-job-kind`, `-job-state`, `-job-message`, `-job-log`. */
	prefix: string;
	state: JobStateName;
	/** Already styled by the caller, since the panels show the step differently. */
	step?: ReactNode;
	message: string | null | undefined;
	messageLabel: string;
	/** The "Job" row; left out when absent. */
	kind?: string;
	wrapKind?: boolean;
	/** Make the state a live region, and read its message out once the job has ended. */
	statusRegion?: boolean;
	/** The dated rows, in order; one with no time is left out. */
	times: [label: string, time: string | null | undefined][];
	/** Extra rows between the message and the times. */
	rows?: ReactNode;
	/** The failed job's Diagnose button: its assistant id and its accessible name. */
	diagnose?: { id: string; name: string };
	/** The job's log; left out when absent. */
	log?: string[];
	listTestId?: string;
	/** What follows the log. */
	children?: ReactNode;
}) {
	const stateText = (
		<>
			<JobState state={state} />
			{step}
			{statusRegion && message && !isActive(state) ? (
				<span className="sr-only">. {message}</span>
			) : null}
		</>
	);
	return (
		<>
			<dl className="pk-kv" data-testid={listTestId}>
				{kind !== undefined ? (
					<>
						<dt className="pk-muted">Job</dt>
						<dd
							className={wrapKind ? "m-0 [overflow-wrap:anywhere]" : "m-0"}
							data-testid={`${prefix}-job-kind`}
						>
							{kind}
						</dd>
					</>
				) : null}
				<dt className="pk-muted">State</dt>
				<dd className="m-0">
					<span
						role={statusRegion ? "status" : undefined}
						data-testid={`${prefix}-job-state`}
					>
						{stateText}
					</span>
				</dd>
				{message ? (
					<>
						<dt className="pk-muted">{messageLabel}</dt>
						<dd
							className="m-0 [overflow-wrap:anywhere]"
							data-testid={`${prefix}-job-message`}
						>
							{message}
						</dd>
					</>
				) : null}
				{rows}
				{times.map(([label, time]) =>
					time ? <TimeRow key={label} label={label} time={time} /> : null,
				)}
			</dl>
			{diagnose && state === "failed" ? (
				<DiagnoseButton
					context={{ kind: "job", id: diagnose.id }}
					name={diagnose.name}
				/>
			) : null}
			{log ? <JobLog idPrefix={prefix} log={log} /> : null}
			{children}
		</>
	);
}

function TimeRow({ label, time }: { label: string; time: string }) {
	return (
		<>
			<dt className="pk-muted">{label}</dt>
			<dd className="m-0">{longTime(time)}</dd>
		</>
	);
}
