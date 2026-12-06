import type { CourseListItem, CourseProfile } from "@portikus/contracts";
import { Badge, Button, Icon, Select, Skeleton, useToast } from "@portikus/ui";
import { useState } from "react";
import { errorText } from "../../api/request.js";
import { CloseCourseConfirm } from "../../course/CloseCourseConfirm.js";
import {
	PROFILE_CHOICES,
	PROFILE_NOTE,
	PROFILE_SUMMARY,
	profileLabel,
} from "../../course/profileText.js";
import { dateTimeText } from "../../course/time.js";
import { AdminGroup } from "../AdminSection.js";
import { CourseRemovals } from "./CoursesGroupRemovals.js";
import {
	useAdminCourses,
	useSetAdminCourseClosed,
	useSetAdminCourseProfile,
} from "./queries.js";

const OPTIONS = PROFILE_CHOICES.map(({ value, label }) => ({ value, label }));

/** Close course, or Reopen course once closed, for one row, with its confirm dialog. */
function CloseCourseButton({ course }: { course: CourseListItem }) {
	const setClosed = useSetAdminCourseClosed();
	const toast = useToast();
	const [asking, setAsking] = useState(false);
	const closed = course.closedAt !== null;
	return (
		<>
			<Button
				variant="secondary"
				onClick={() => {
					setClosed.reset();
					setAsking(true);
				}}
			>
				{closed ? "Reopen" : "Close"} <span className="sr-only">{course.title}</span>
			</Button>
			{asking ? (
				<CloseCourseConfirm
					courseTitle={course.title}
					close={!closed}
					pending={setClosed.isPending}
					error={setClosed.error}
					onCancel={() => setAsking(false)}
					onConfirm={() =>
						setClosed.mutate(
							{ courseId: course.id, close: !closed },
							{
								onSuccess: () => {
									setAsking(false);
									toast.show({
										tone: "success",
										title: `${course.title} is ${closed ? "open again" : "closed"}`,
									});
								},
							},
						)
					}
				/>
			) : null}
		</>
	);
}

/**
 * The LTI courses on the site, the interface their students get, whether
 * each is closed, and who was removed from it (SPEC.md §5.2, §8.7, §20.1).
 * A profile change saves as soon as it is chosen.
 */
export function CoursesGroup() {
	const courses = useAdminCourses();
	const save = useSetAdminCourseProfile();
	const toast = useToast();
	const list = courses.data;
	// The choice asked for, kept in state so the select shows it before the request answers.
	const [asked, setAsked] = useState<{
		courseId: string;
		profile: CourseProfile;
	} | null>(null);

	function choose(courseId: string, title: string, profile: CourseProfile) {
		if (save.isPending) return;
		setAsked({ courseId, profile });
		save.mutate(
			{ courseId, profile },
			{
				onSettled: () => setAsked(null),
				onSuccess: (saved) =>
					toast.show({
						tone: "success",
						title: `${title} is now ${profileLabel(saved.profile)}`,
					}),
				onError: (failure) =>
					toast.show({
						tone: "danger",
						title: "Profile not saved",
						children: errorText(failure),
					}),
			},
		);
	}

	return (
		<AdminGroup
			id="admin-signin-courses"
			title="Courses"
			description={`${PROFILE_SUMMARY} ${PROFILE_NOTE}`}
			testId="admin-signin-courses"
		>
			{courses.isError ? (
				<p className="pk-text-compact m-0" data-testid="courses-error">
					{errorText(courses.error)}
				</p>
			) : !list ? (
				<Skeleton variant="block" height={96} />
			) : list.length === 0 ? (
				<p className="pk-text-compact pk-muted m-0" data-testid="courses-empty">
					No courses yet. A course appears here after someone opens Portikus from it in
					a learning management system.
				</p>
			) : (
				<ul className="m-0 grid list-none gap-0 p-0" data-testid="courses-list">
					{list.map((course) => {
						const pending = asked?.courseId === course.id;
						return (
							<li
								key={course.id}
								className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-line py-3 first:border-t-0 first:pt-0"
								data-testid="courses-row"
							>
								<div className="min-w-[min(100%,14rem)] flex-1 [overflow-wrap:anywhere]">
									<span className="pk-text-compact block font-semibold">
										{course.title}
									</span>
									<span className="pk-text-caption pk-muted block">
										{course.platformName}
									</span>
									{course.closedAt ? (
										<span
											className="pk-text-caption mt-1 flex flex-wrap items-center gap-x-2"
											data-testid="courses-row-closed"
										>
											<Badge tone="neutral">
												<Icon name="lock" size="sm" />
												Closed
											</Badge>
											<span className="pk-muted">
												<time dateTime={course.closedAt}>
													{dateTimeText(course.closedAt)}
												</time>
											</span>
										</span>
									) : null}
								</div>
								<div className="w-48 max-w-full">
									<Select
										id={`course-profile-${course.id}`}
										label={<span className="sr-only">Profile for {course.title}</span>}
										options={OPTIONS}
										value={pending ? asked.profile : course.profile}
										ariaDisabled={pending}
										onValueChange={(value) =>
											choose(course.id, course.title, value as CourseProfile)
										}
									/>
								</div>
								<CloseCourseButton course={course} />
								<CourseRemovals courseId={course.id} courseTitle={course.title} />
							</li>
						);
					})}
				</ul>
			)}
		</AdminGroup>
	);
}
