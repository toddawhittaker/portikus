import type { CourseRemoval } from "@portikus/contracts";
import { Button, Skeleton } from "@portikus/ui";
import { useRef, useState } from "react";
import { errorText } from "../../api/request.js";
import { LiftRemovalConfirm } from "../../course/LiftRemovalConfirm.js";
import { dateTimeText } from "../../course/time.js";
import { useAdminCourseRemovals, useAdminLiftRemoval } from "./queries.js";

/**
 * The students removed from one course, read when the administrator opens
 * the list, each with Lift removal (SPEC.md section 5.2).
 */
export function CourseRemovals({
	courseId,
	courseTitle,
}: {
	courseId: string;
	courseTitle: string;
}) {
	const [open, setOpen] = useState(false);
	const removals = useAdminCourseRemovals(courseId, open);
	const lift = useAdminLiftRemoval(courseId);
	const [lifting, setLifting] = useState<CourseRemoval | null>(null);
	const [lifted, setLifted] = useState("");
	const summary = useRef<HTMLElement>(null);
	// Set by a successful lift, whose row leaves, so focus goes to the summary.
	const liftedRow = useRef(false);
	const list = removals.data;

	return (
		<details
			className="basis-full"
			onToggle={(event) => setOpen(event.currentTarget.open)}
			data-testid="course-removals"
		>
			<summary
				className="pk-focus-ring pk-text-compact w-fit cursor-pointer rounded-sm"
				ref={summary}
			>
				Removed students <span className="sr-only">of {courseTitle}</span>
			</summary>
			<div className="grid gap-2 pt-2">
				{removals.isError ? (
					<p className="pk-text-compact m-0 text-status-error" role="alert">
						{errorText(removals.error)}
					</p>
				) : !list ? (
					<Skeleton variant="block" height={32} />
				) : list.length === 0 ? (
					<p className="pk-text-compact pk-muted m-0">
						Nobody is removed from this course.
					</p>
				) : (
					<ul className="m-0 grid list-none gap-2 p-0">
						{list.map((removal) => (
							<li
								key={removal.userId}
								className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1"
							>
								<span className="min-w-0 [overflow-wrap:anywhere]">
									<span className="pk-text-compact block">{removal.displayName}</span>
									<span className="pk-text-caption pk-muted block">
										Removed{" "}
										<time dateTime={removal.removedAt}>
											{dateTimeText(removal.removedAt)}
										</time>
									</span>
								</span>
								<Button
									variant="secondary"
									size="sm"
									onClick={() => {
										liftedRow.current = false;
										lift.reset();
										setLifting(removal);
									}}
								>
									Lift removal <span className="sr-only">of {removal.displayName}</span>
								</Button>
							</li>
						))}
					</ul>
				)}
				<p className="sr-only" role="status">
					{lifted}
				</p>
			</div>
			{lifting ? (
				<LiftRemovalConfirm
					courseTitle={courseTitle}
					displayName={lifting.displayName}
					pending={lift.isPending}
					error={lift.error}
					onCancel={() => {
						liftedRow.current = false;
						setLifting(null);
					}}
					onConfirm={() =>
						lift.mutate(lifting.userId, {
							onSuccess: () => {
								liftedRow.current = true;
								setLifting(null);
								setLifted(
									`Lifted the removal of ${lifting.displayName} from ${courseTitle}`,
								);
							},
						})
					}
					// The row is gone after a lift; the list's summary is what stays.
					returnFocusTo={() => (liftedRow.current ? summary.current : null)}
				/>
			) : null}
		</details>
	);
}
