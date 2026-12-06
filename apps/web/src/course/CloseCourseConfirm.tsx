import { ConfirmDialog, ConfirmDialogRoot } from "@portikus/ui";
import { errorText } from "../api/request.js";

/**
 * Closing or reopening a course, for its instructors on the Course page and
 * for administrators on the Sign-in tab (SPEC.md section 5.2). The dialog
 * says what closing does before anything changes.
 */
export function CloseCourseConfirm({
	courseTitle,
	close,
	pending,
	error,
	onConfirm,
	onCancel,
}: {
	courseTitle: string;
	/** True to close the course, false to reopen it. */
	close: boolean;
	pending: boolean;
	error: unknown;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const failure = error ? (
		<span
			className="mt-2 block text-status-error"
			role="alert"
			data-testid="close-course-error"
		>
			{errorText(
				error,
				close
					? "Portikus could not close the course. Try again."
					: "Portikus could not reopen the course. Try again.",
			)}
		</span>
	) : null;
	return (
		<ConfirmDialogRoot open onOpenChange={(open) => !open && onCancel()}>
			{close ? (
				<ConfirmDialog
					testId="dialog-close-course"
					title={`Close ${courseTitle}?`}
					description={
						<>
							Do this at the end of term. Students whose courses are all closed get a
							page that only downloads their projects. You can reopen the course later.
							{failure}
						</>
					}
					lost={[
						"students' terminals, editor, coding agents and previews, unless another course of theirs is open",
						"the daily roster sync",
						"live help sessions in this course, which end now",
						"new shares to this course's instructors",
					]}
					survives={[
						"students' projects, which they can still download",
						"instructors' access, roster, history and existing shares",
					]}
					confirmLabel="Close course"
					pending={pending}
					onCancel={onCancel}
					onConfirm={() => {
						if (!pending) onConfirm();
					}}
				/>
			) : (
				<ConfirmDialog
					testId="dialog-reopen-course"
					destructive={false}
					title={`Reopen ${courseTitle}?`}
					description={
						<>
							Students get their full workspace back on their next visit, the daily
							roster sync starts again, and they can ask for live help and share
							projects again.
							{failure}
						</>
					}
					confirmLabel="Reopen course"
					pending={pending}
					onCancel={onCancel}
					onConfirm={() => {
						if (!pending) onConfirm();
					}}
				/>
			)}
		</ConfirmDialogRoot>
	);
}
