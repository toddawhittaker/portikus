import type { Project, ShareAudienceCourse, ShareViewer } from "@portikus/contracts";
import { SHARE_DURATION_HOURS } from "@portikus/contracts";
import { Button, Dialog, DialogRoot, Skeleton } from "@portikus/ui";
import { useEffect, useState } from "react";
import { ApiError } from "../api/request.js";
import { DialogError } from "../common/DialogError.js";
import { shortTime, timeAgo, timeLeft } from "../text.js";
import { useChangeProjectShare, useProjectShare } from "./queries.js";

/** True while the share is open: the server drops an ended one at the next read. */
export function isOpenShare(endsAt: string | undefined, now: number): boolean {
	return endsAt !== undefined && Date.parse(endsAt) > now;
}

/** A course's instructors as the dialog names them. */
function instructorNames(course: ShareAudienceCourse | undefined): string {
	if (!course || course.instructors.length === 0) return "no instructor yet";
	return course.instructors.join(", ");
}

/** The course a new share goes to: the only one, or the one picked. */
function choice(
	audience: ShareAudienceCourse[],
	picked: string | null,
): string | undefined {
	const only = audience.length === 1 ? audience[0] : undefined;
	return only?.courseId ?? audience.find((one) => one.courseId === picked)?.courseId;
}

/** What "Who can see it" says, for `courses` open courses and the chosen one. */
function audienceText(
	courses: number,
	sharing: boolean,
	title: string | undefined,
	course: ShareAudienceCourse | undefined,
): string {
	if (courses === 0 && !sharing) {
		return "Nobody yet. You are in no open course, so there is no instructor to share with.";
	}
	if (title === undefined)
		return "The instructors of the course you choose, and nobody else.";
	return `The instructors of ${title}: ${instructorNames(course)}.`;
}

/** What "How long" says: the time left of an open share, or how long one lasts. */
function timeText(share: { endsAt: string } | null, now: number): string {
	return share
		? `${timeLeft(share.endsAt, now)}. It ends by itself after ${SHARE_DURATION_HOURS} hours, or when you stop it.`
		: `${SHARE_DURATION_HOURS} hours, or until you stop it.`;
}

/** Which course a share goes to, asked only when the student has several. */
function CoursePicker({
	audience,
	picked,
	invalid,
	onPick,
}: {
	audience: ShareAudienceCourse[];
	picked: string | null;
	invalid: boolean;
	onPick: (courseId: string) => void;
}) {
	return (
		<fieldset
			className="m-0 mb-4 grid gap-2 border-0 p-0"
			data-testid="share-course-picker"
			aria-describedby={invalid ? "share-course-error" : undefined}
		>
			<legend className="mb-2 p-0 font-medium text-sm text-ink">
				Which course should see it
			</legend>
			{audience.map((course) => (
				<label key={course.courseId} className="flex items-start gap-2 text-sm">
					<input
						type="radio"
						name="share-course"
						className="pk-focus-ring mt-0.5"
						value={course.courseId}
						checked={picked === course.courseId}
						aria-invalid={invalid || undefined}
						onChange={() => onPick(course.courseId)}
					/>
					<span>
						{course.courseTitle}
						<span className="block text-ink-muted">
							Instructors: {instructorNames(course)}
						</span>
					</span>
				</label>
			))}
			{invalid ? (
				<p
					id="share-course-error"
					role="alert"
					className="m-0 text-sm text-status-error"
					data-testid="share-course-error"
				>
					Choose a course first.
				</p>
			) : null}
		</fieldset>
	);
}

/** Who sees what, and for how long. */
function ShareTerms({ audience, time }: { audience: string; time: string }) {
	return (
		<dl className="pk-dl" data-testid="share-terms">
			<dt>Who can see it</dt>
			<dd data-testid="share-audience">{audience}</dd>
			<dt>What they see</dt>
			<dd>
				The project's files, its Git status and changes, and the latest check results.
			</dd>
			<dt>Never</dt>
			<dd>
				Your terminals, previews, or secret files such as{" "}
				<code className="pk-mono-small">.env</code>.
			</dd>
			<dt>How long</dt>
			<dd data-testid="share-time">{time}</dd>
		</dl>
	);
}

/** The instructors who opened the open share, by name. */
function ShareViewers({ viewers, now }: { viewers: ShareViewer[]; now: number }) {
	return (
		<section aria-labelledby="share-viewers-heading" className="mt-4">
			<h3 id="share-viewers-heading" className="pk-text-label m-0">
				Who has looked
			</h3>
			{viewers.length === 0 ? (
				<p className="pk-list-meta mt-1" data-testid="share-no-viewers">
					No instructor has looked yet. You get a notification when one does.
				</p>
			) : (
				<ul className="m-0 mt-1 pl-0 list-none" data-testid="share-viewers">
					{viewers.map((viewer) => (
						<li key={`${viewer.displayName}-${viewer.firstViewedAt}`}>
							{viewer.displayName}, last looked{" "}
							{timeAgo(viewer.lastViewedAt, now).toLowerCase()}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** A closed course's refusal says why sharing with it stopped (SPEC.md section 5.2). */
export function shareError(error: unknown): unknown {
	if (error instanceof ApiError && error.code === "COURSE_CLOSED") {
		return new ApiError(
			error.status,
			"That course is closed, so projects can no longer be shared with its instructors.",
			error.code,
		);
	}
	return error;
}

/**
 * Share one project, read-only, with the instructors of one of the student's
 * courses (SPEC.md §5.2). The dialog asks which course only when there are
 * several, says who sees what and for how long before anything starts, warns
 * that passwords do not belong in project files, and lists who has looked
 * while it runs.
 */
export function ShareDialog({
	workspaceId,
	project,
	onClose,
}: {
	workspaceId: string;
	project: Project;
	onClose: () => void;
}) {
	const status = useProjectShare(workspaceId, project.id);
	const change = useChangeProjectShare(workspaceId, project.id);
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);

	const share = status.data?.share ?? null;
	const sharing = isOpenShare(share?.endsAt, now);
	const viewers = status.data?.viewers ?? [];
	const audience = status.data?.audience ?? [];
	// With one course there is nothing to ask; with several the student picks.
	const [picked, setPicked] = useState<string | null>(null);
	const [pickError, setPickError] = useState(false);
	const chosen = sharing ? share?.courseId : choice(audience, picked);
	const chosenCourse = audience.find((course) => course.courseId === chosen);
	const chosenTitle = sharing ? share?.courseTitle : chosenCourse?.courseTitle;
	function start() {
		if (chosen === undefined) {
			setPickError(true);
			return;
		}
		change.mutate({ action: "start", courseId: chosen });
	}
	// Says what the last Start or Stop did; empty until one succeeds.
	const changed = change.isSuccess
		? change.data.share
			? `Sharing until ${shortTime(change.data.share.endsAt)}.`
			: "Sharing stopped."
		: "";

	return (
		<DialogRoot open onOpenChange={(open) => !open && onClose()}>
			<Dialog
				testId="dialog-share-project"
				title={`Share ${project.name} with my instructors`}
				description="Instructors can look at this project, read-only, only while you share it."
				onClose={onClose}
				footer={
					<>
						<Button variant="secondary" onClick={onClose}>
							Close
						</Button>
						{status.data &&
							(sharing ? (
								<Button
									data-testid="share-stop"
									variant="secondary"
									loading={change.isPending}
									onClick={() => change.mutate({ action: "stop" })}
								>
									Stop sharing
								</Button>
							) : audience.length > 0 ? (
								<Button
									data-testid="share-start"
									variant="primary"
									loading={change.isPending}
									onClick={start}
								>
									Start sharing
								</Button>
							) : null)}
					</>
				}
			>
				{/* Always mounted, so the change is announced. */}
				<p className="pk-visually-hidden" role="status" data-testid="share-status">
					{changed}
				</p>
				{status.isPending ? (
					<Skeleton />
				) : status.isError ? (
					<DialogError error={status.error} />
				) : (
					<>
						{!sharing && audience.length > 1 ? (
							<CoursePicker
								audience={audience}
								picked={picked}
								invalid={pickError}
								onPick={(courseId) => {
									setPicked(courseId);
									setPickError(false);
								}}
							/>
						) : null}
						<ShareTerms
							audience={audienceText(
								audience.length,
								sharing,
								chosenTitle,
								chosenCourse,
							)}
							time={timeText(sharing ? share : null, now)}
						/>
						<p
							className="m-0 mt-4 text-sm text-status-warning"
							data-testid="share-warning"
						>
							Instructors of {chosenTitle ?? "the chosen course"} will see every file,
							Git change and check output in this project, so passwords do not belong in
							project files.
						</p>
						{sharing ? <ShareViewers viewers={viewers} now={now} /> : null}
						<DialogError error={shareError(change.error)} />
					</>
				)}
			</Dialog>
		</DialogRoot>
	);
}
