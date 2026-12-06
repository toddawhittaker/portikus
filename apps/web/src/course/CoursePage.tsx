import type {
	ActiveCourseMember,
	CourseMember,
	CourseSummary,
	RemovedCourseMember,
} from "@portikus/contracts";
import {
	Badge,
	Button,
	Icon,
	IconButton,
	Menu,
	MenuItem,
	MenuRoot,
	MenuTrigger,
	PageIntro,
	StateBadge,
	Toggletip,
} from "@portikus/ui";
import { Link, useParams } from "@tanstack/react-router";
import * as React from "react";
import { ApiError } from "../api/request.js";
import { AssistantProvider } from "../assistant/AssistantContext.js";
import { AssistantButton, AssistantPanel } from "../assistant/AssistantPanel.js";
import { usePageTitle } from "../pageTitle.js";
import { useMe } from "../useMe.js";
import { CloseCourseConfirm } from "./CloseCourseConfirm.js";
import { CourseFrame } from "./CourseFrame.js";
import { LiveHelpCard, MemberCounts } from "./CourseGlance.js";
import { CourseEyebrow } from "./CourseHead.js";
import { CourseProfile } from "./CourseProfile.js";
import { CourseStatus } from "./CourseStatus.js";
import { CourseStuck } from "./CourseStuck.js";
import { CourseUsage } from "./CourseUsage.js";
import { LiftRemovalConfirm } from "./LiftRemovalConfirm.js";
import { useLiveSessions } from "./live/queries.js";
import {
	attentionFirst,
	filterMembers,
	MEMBER_FILTER_LABEL,
	MEMBER_FILTERS,
	type MemberFilter,
	waitingText,
} from "./memberFilter.js";
import { useCourseMembers, useLiftRemoval, useSetCourseClosed } from "./queries.js";
import { RemoveMemberConfirm } from "./RemoveMemberConfirm.js";
import { RosterStatus } from "./RosterStatus.js";
import { useCourseShares } from "./shared/queries.js";
import { dateTimeText } from "./time.js";
import "./course.css";
import "./glance.css";

const ROLE_LABEL: Record<CourseMember["role"], string> = {
	student: "Student",
	instructor: "Instructor",
};

/**
 * Below this container width the Role and Last launch columns fold into the
 * Name cell; at a 768 px window all five columns still fit.
 */
const WIDE_ONLY = "@max-2xl:hidden";
const NARROW_ONLY = "hidden @max-2xl:block";

/**
 * Only students who launched can be removed; instructors are the learning
 * system's to change, and a roster-only person has no membership yet.
 */
function canRemove(
	member: CourseMember,
	myId: string | null,
): member is ActiveCourseMember {
	return (
		member.status === "active" && member.role === "student" && member.userId !== myId
	);
}

/**
 * A stable key for a member row: the account id, or, for a roster-only person
 * with no account yet, their place in the whole member list, which filters
 * and searches do not change; the list is replaced on each roster sync.
 */
export function memberKey(member: CourseMember, all: readonly CourseMember[]): string {
	return member.userId ?? `roster-${all.indexOf(member)}`;
}

/** A row with an actions menu: Remove for an active student, Lift removal for a removed one. */
function hasActions(member: CourseMember, myId: string | null): boolean {
	return canRemove(member, myId) || member.status === "removed";
}

/** The member whose actions button takes focus after a row leaves: the next, else the previous. */
export function nextActionable(
	members: CourseMember[],
	goneId: string,
	myId: string | null,
): string | null {
	const index = members.findIndex((member) => member.userId === goneId);
	const others = (list: CourseMember[]) =>
		list.find((member) => hasActions(member, myId))?.userId ?? null;
	return (
		others(members.slice(index + 1)) ??
		others(members.slice(0, index).reverse()) ??
		null
	);
}

/** When a member last launched; someone on the roster who never has reads "Never". */
function LastLaunch({ member }: { member: CourseMember }) {
	// Removing deletes the membership, and its launch time with it.
	if (member.status === "removed")
		return (
			<>
				<span aria-hidden="true">—</span>
				<span className="sr-only">Not recorded</span>
			</>
		);
	const at = member.lastLaunchAt;
	if (at === null) return <>Never</>;
	return <time dateTime={at}>{dateTimeText(at)}</time>;
}

/** The name search and the filter chips above the Members table, each chip with its count. */
function MemberTools({
	members,
	query,
	onQuery,
	filter,
	onFilter,
	waiting,
}: {
	members: CourseMember[];
	query: string;
	onQuery: (query: string) => void;
	filter: MemberFilter;
	onFilter: (filter: MemberFilter) => void;
	waiting: ReadonlySet<string>;
}) {
	return (
		<div className="pk-members-tools">
			<label className="pk-members-search">
				<span className="sr-only">Search members by name</span>
				<Icon name="search" size="sm" className="pk-members-search-icon" />
				<input
					type="search"
					className="pk-focus-ring"
					placeholder="Search by name"
					value={query}
					onChange={(event) => onQuery(event.target.value)}
					data-testid="course-members-search"
				/>
			</label>
			<fieldset className="pk-chips" data-testid="course-members-filter">
				<legend className="sr-only">Show members</legend>
				{MEMBER_FILTERS.map((option) => {
					const count = filterMembers(members, option, query, waiting).length;
					// A course nobody teaches from Portikus yet has no instructor rows to show.
					if (option === "instructors" && count === 0 && filter !== option) return null;
					return (
						<button
							key={option}
							type="button"
							className="pk-chip pk-focus-ring"
							aria-pressed={filter === option}
							onClick={() => onFilter(option)}
						>
							<Icon name="check" size="sm" className="pk-chip-tick" />
							{MEMBER_FILTER_LABEL[option]}
							<span className="pk-chip-count pk-num">{count}</span>
						</button>
					);
				})}
			</fieldset>
		</div>
	);
}

/** The Members live region: loading, failure, an empty course, or a search with no matches. */
function MembersStatus({
	failed,
	notFound,
	total,
	shown,
}: {
	failed: boolean;
	notFound: boolean;
	total: number | undefined;
	shown: number;
}) {
	return (
		<CourseStatus>
			{failed ? (
				<span data-testid="course-error">
					{notFound
						? "This course was not found, or you are not an instructor in it."
						: "Portikus could not load this course. Reload the page to try again."}
				</span>
			) : total === undefined ? (
				"Loading this course…"
			) : total === 0 ? (
				<span data-testid="course-members-empty">
					Nobody has opened Portikus from this course yet.
				</span>
			) : shown === 0 ? (
				<span data-testid="course-members-none-match">
					No members match. Clear the search or choose All.
				</span>
			) : null}
		</CourseStatus>
	);
}

/** One member's row: name, role, last launch, workspace with any warning, and the row actions. */
function MemberRow({
	rowId,
	member,
	courseId,
	shares,
	waitingLabel,
	removable,
	onRemove,
	onLift,
}: {
	rowId: string;
	member: CourseMember;
	courseId: string;
	shares: { projectId: string; projectName: string }[];
	/** "Waiting 12 min" while they wait in live help, else null. */
	waitingLabel: string | null;
	removable: boolean;
	onRemove: (member: ActiveCourseMember) => void;
	onLift: (member: RemovedCourseMember) => void;
}) {
	return (
		<tr
			data-waiting={waitingLabel ? "" : undefined}
			data-removed={member.status === "removed" ? "" : undefined}
		>
			{/* Named by the name alone, so the other cells' row header is not
		    read with the role and launch folded under it. */}
			<th
				scope="row"
				className="whitespace-normal py-2 font-semibold [overflow-wrap:anywhere]"
				aria-labelledby={`member-name-${rowId}`}
			>
				<span id={`member-name-${rowId}`}>{member.displayName}</span>
				<span className={`${NARROW_ONLY} pk-cell-muted text-xs font-normal`}>
					{ROLE_LABEL[member.role]}
					<span aria-hidden="true"> · </span>
					<span className="sr-only">, </span>
					Last launch <LastLaunch member={member} />
				</span>
			</th>
			<td className={`${WIDE_ONLY} pk-cell-muted`}>{ROLE_LABEL[member.role]}</td>
			<td className={WIDE_ONLY}>
				<LastLaunch member={member} />
			</td>
			<td>
				<span className="pk-members-state">
					{member.status === "removed" ? (
						<span className="pk-cell-muted" data-testid="course-member-removed">
							Removed{" "}
							<time dateTime={member.removedAt}>{dateTimeText(member.removedAt)}</time>
						</span>
					) : member.workspaceState ? (
						<StateBadge
							state={member.workspaceState}
							statusRole={false}
							plain={member.workspaceState !== "error"}
						/>
					) : (
						<span className="pk-cell-muted">
							{member.status === "not_started" ? "Not started" : "No workspace"}
						</span>
					)}
					{waitingLabel ? (
						<Badge tone="warning">
							<Icon name="help" size="sm" />
							{waitingLabel}
						</Badge>
					) : null}
				</span>
			</td>
			<td className="pk-cell-actions">
				{/* Wraps in a narrow table, so the link and menu are never clipped. */}
				<div className="pk-row-actions">
					{shares.map((share) => (
						<Link
							key={share.projectId}
							to="/course/$courseId/shares/$projectId"
							params={{ courseId, projectId: share.projectId }}
							className="pk-row-link pk-focus-ring"
						>
							<Icon name="folder" size="sm" />
							Shared project
							<span className="sr-only">
								: {share.projectName} by {member.displayName}
							</span>
						</Link>
					))}
					{member.status === "removed" ? (
						<MenuRoot>
							<MenuTrigger asChild>
								<IconButton
									icon="more"
									size="sm"
									label={`Actions for ${member.displayName}`}
									data-remove-id={member.userId}
								/>
							</MenuTrigger>
							<Menu label={`Actions for ${member.displayName}`} align="end">
								<MenuItem
									icon="restart"
									testId="course-member-lift"
									onSelect={() => onLift(member)}
								>
									Lift removal
								</MenuItem>
							</Menu>
						</MenuRoot>
					) : !removable || member.status !== "active" ? null : (
						<MenuRoot>
							<MenuTrigger asChild>
								<IconButton
									icon="more"
									size="sm"
									label={`Actions for ${member.displayName}`}
									data-remove-id={member.userId}
								/>
							</MenuTrigger>
							<Menu label={`Actions for ${member.displayName}`} align="end">
								<MenuItem
									icon="trash"
									danger
									testId="course-member-remove"
									onSelect={() => onRemove(member)}
								>
									Remove from course
								</MenuItem>
							</Menu>
						</MenuRoot>
					)}
				</div>
			</td>
		</tr>
	);
}

/**
 * When the course closed and what that means, under the page title; nothing
 * while it is open (SPEC.md section 5.2).
 */
function ClosedNote({ course }: { course: CourseSummary }) {
	if (course.closedAt === null) return null;
	return (
		<p className="pk-text-body pk-muted m-0" data-testid="course-closed-note">
			Closed <time dateTime={course.closedAt}>{dateTimeText(course.closedAt)}</time>.
			Students whose courses are all closed can only download their projects.
		</p>
	);
}

/** Close course, or Reopen course once closed, with its confirm dialog. */
function CloseControl({
	course,
	onChanged,
}: {
	course: CourseSummary;
	/** What changed, for the page's status region. */
	onChanged: (said: string) => void;
}) {
	const setClosed = useSetCourseClosed(course.id);
	const [asking, setAsking] = React.useState(false);
	const closed = course.closedAt !== null;
	return (
		<>
			<Button
				variant="secondary"
				iconStart={closed ? undefined : "lock"}
				onClick={() => {
					setClosed.reset();
					setAsking(true);
				}}
				data-testid="course-close-toggle"
			>
				{closed ? "Reopen course" : "Close course"}
			</Button>
			{asking ? (
				<CloseCourseConfirm
					courseTitle={course.title}
					close={!closed}
					pending={setClosed.isPending}
					error={setClosed.error}
					onCancel={() => setAsking(false)}
					onConfirm={() =>
						setClosed.mutate(!closed, {
							onSuccess: () => {
								setAsking(false);
								onChanged(`${closed ? "Reopened" : "Closed"} ${course.title}`);
							},
						})
					}
				/>
			) : null}
		</>
	);
}

/** `/course/:courseId`: who has opened Portikus from this course, and removing them. */
export function CourseMembersPage() {
	const { courseId } = useParams({ from: "/course/$courseId" });
	const me = useMe();
	// Students never get the assistant (SPEC.md section 20.5).
	const staff =
		me.status === "authenticated" &&
		(me.user.role === "instructor" || me.user.role === "administrator");
	return (
		<AssistantProvider>
			<CourseFrame
				testId="page-course"
				labelledBy="course-title"
				actions={staff ? <AssistantButton /> : undefined}
				aside={staff ? <AssistantPanel courseId={courseId} /> : undefined}
			>
				<CourseMembers />
			</CourseFrame>
		</AssistantProvider>
	);
}

function CourseMembers() {
	const { courseId } = useParams({ from: "/course/$courseId" });
	const members = useCourseMembers(courseId);
	const shares = useCourseShares(courseId);
	const me = useMe();
	const myId = me.status === "authenticated" ? me.user.id : null;
	const [removing, setRemoving] = React.useState<ActiveCourseMember | null>(null);
	const [lifting, setLifting] = React.useState<RemovedCourseMember | null>(null);
	const lift = useLiftRemoval(courseId);
	const [removedText, setRemovedText] = React.useState("");
	const headingRef = React.useRef<HTMLHeadingElement>(null);
	// Set by a successful lift, whose row leaves, so the closing dialog focuses what is left.
	const liftedNext = React.useRef<{ next: string | null } | null>(null);
	const data = members.data;
	// An instructor sees each member's open shares; a failed shares read just shows no links.
	const openShares = shares.data?.shares ?? [];
	const notFound = members.error instanceof ApiError && members.error.status === 404;
	usePageTitle(data?.course.title ?? "Course");
	const [query, setQuery] = React.useState("");
	const [filter, setFilter] = React.useState<MemberFilter>("all");
	const live = useLiveSessions(courseId);
	const sessions = live.data?.sessions;
	const waitingSince = React.useMemo(() => {
		const since = new Map<string, string>();
		for (const session of sessions ?? []) {
			const was = since.get(session.userId);
			if (!was || session.startedAt < was) since.set(session.userId, session.startedAt);
		}
		return since;
	}, [sessions]);
	const waiting = React.useMemo(() => new Set(waitingSince.keys()), [waitingSince]);
	const shown = data
		? attentionFirst(filterMembers(data.members, filter, query, waiting), waitingSince)
		: [];
	const now = Date.now();

	return (
		<>
			<div className="pk-admin-head">
				<CourseEyebrow title={data?.course.title} courseId={courseId} />
				<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
					<h1
						className="pk-text-display pk-admin-title"
						id="course-title"
						ref={headingRef}
						tabIndex={-1}
					>
						{data?.course.title ?? "Course"}
					</h1>
					{data ? (
						<p className="pk-course-source m-0">{data.course.platformName}</p>
					) : null}
					{data?.course.closedAt ? (
						<Badge tone="neutral" data-testid="course-closed-badge">
							<Icon name="lock" size="sm" />
							Closed
						</Badge>
					) : null}
					{data ? (
						<div className="ml-auto">
							<CloseControl course={data.course} onChanged={setRemovedText} />
						</div>
					) : null}
				</div>
				{data ? <ClosedNote course={data.course} /> : null}
				<PageIntro
					id="course"
					summary="About the Course page"
					lead="Who has opened Portikus from this course, and how their workspaces are doing."
					helpHref="/help#instructor-course"
				>
					People who have opened Portikus from this course, and, when roster sync is on,
					people on the course roster who have not yet. Remove takes a student out of
					the course until you lift the removal. Their account, workspace and files
					stay. You can also choose the interface your students see, and close the
					course at the end of term.
				</PageIntro>
			</div>
			{/* A course that could not load has nothing to glance at; the status line says why. */}
			{members.isError ? null : (
				<div className="pk-course-glance mt-4">
					{data && data.members.length > 0 ? (
						<MemberCounts members={data.members} waiting={waiting} />
					) : null}
					<LiveHelpCard courseId={courseId} sessions={sessions} failed={live.isError} />
				</div>
			)}
			<section
				className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-3"
				aria-labelledby="members-title"
			>
				<div className="pk-members-head">
					<h2 className="pk-text-heading m-0" id="members-title">
						Members
						{data && data.members.length > 0 ? (
							<span className="pk-members-count pk-num">
								{shown.length === data.members.length
									? data.members.length
									: `${shown.length} of ${data.members.length}`}
							</span>
						) : null}
					</h2>
					{data && data.members.length > 0 ? (
						<MemberTools
							members={data.members}
							query={query}
							onQuery={setQuery}
							filter={filter}
							onFilter={setFilter}
							waiting={waiting}
						/>
					) : null}
				</div>
			</section>
			<MembersStatus
				failed={members.isError}
				notFound={notFound}
				total={data?.members.length}
				shown={shown.length}
			/>
			<span className="sr-only" role="status" data-testid="course-removed">
				{removedText}
			</span>
			{data && shown.length > 0 ? (
				// overflow-clip, not the wrap's overflow auto, so the header sticks to the scrolling <main>.
				// A narrow wrap folds Role and Last launch under the name, so nothing scrolls sideways.
				<div className="pk-table-wrap @container mt-3 overflow-clip">
					<table
						className="pk-table pk-table--page pk-members-table"
						data-testid="course-members"
					>
						<caption className="sr-only">People in this course</caption>
						<thead>
							<tr>
								<th scope="col">Name</th>
								<th scope="col" className={WIDE_ONLY}>
									Role
								</th>
								<th scope="col" className={WIDE_ONLY}>
									<span className="inline-flex items-center gap-1">
										Last launch
										<Toggletip label="Last launch">
											When they last opened Portikus from this course in your learning
											system.
										</Toggletip>
									</span>
								</th>
								<th scope="col">Workspace</th>
								<th scope="col" className="pk-cell-actions">
									<span className="sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{shown.map((member) => (
								<MemberRow
									key={memberKey(member, data.members)}
									rowId={memberKey(member, data.members)}
									member={member}
									courseId={courseId}
									shares={openShares.filter((share) => share.userId === member.userId)}
									waitingLabel={
										member.userId !== null && waitingSince.has(member.userId)
											? waitingText(waitingSince.get(member.userId) ?? "", now)
											: null
									}
									removable={canRemove(member, myId)}
									onRemove={(who) => setRemoving(who)}
									onLift={(who) => {
										liftedNext.current = null;
										lift.reset();
										setLifting(who);
									}}
								/>
							))}
						</tbody>
					</table>
				</div>
			) : null}
			{members.isError ? null : <CourseStuck courseId={courseId} />}
			<section className="mt-10 grid gap-4" aria-labelledby="course-settings-title">
				<h2 className="pk-text-heading m-0" id="course-settings-title">
					Course settings
				</h2>
				<div className="grid items-start gap-4 @container lg:grid-cols-2">
					{data ? (
						<div className="pk-card p-5">
							<RosterStatus courseId={courseId} roster={data.roster} />
						</div>
					) : null}
					<div className="pk-card p-5">
						<CourseProfile courseId={courseId} />
					</div>
				</div>
			</section>
			<div className="mt-10">
				<CourseUsage courseId={courseId} />
			</div>
			{data && removing ? (
				<RemoveMemberConfirm
					courseId={courseId}
					courseTitle={data.course.title}
					member={removing}
					onClose={() => setRemoving(null)}
					onRemoved={() => {
						setRemoving(null);
						setRemovedText(`Removed ${removing.displayName} from ${data.course.title}`);
					}}
					// The row stays, marked removed, and its menu now holds Lift removal.
					returnFocusTo={() =>
						document.querySelector<HTMLElement>(
							`[data-remove-id="${removing.userId}"]`,
						) ?? headingRef.current
					}
				/>
			) : null}
			{data && lifting ? (
				<LiftRemovalConfirm
					courseTitle={data.course.title}
					displayName={lifting.displayName}
					pending={lift.isPending}
					error={lift.error}
					onCancel={() => setLifting(null)}
					onConfirm={() =>
						lift.mutate(lifting.userId, {
							onSuccess: () => {
								liftedNext.current = {
									next: nextActionable(data.members, lifting.userId, myId),
								};
								setLifting(null);
								setRemovedText(
									`Lifted the removal of ${lifting.displayName} from ${data.course.title}`,
								);
							},
						})
					}
					returnFocusTo={() => {
						const lifted = liftedNext.current;
						liftedNext.current = null;
						if (!lifted)
							return document.querySelector<HTMLElement>(
								`[data-remove-id="${lifting.userId}"]`,
							);
						const button = lifted.next
							? document.querySelector<HTMLElement>(`[data-remove-id="${lifted.next}"]`)
							: null;
						// With nothing left to act on, the heading, not the hidden caption.
						return button ?? headingRef.current;
					}}
				/>
			) : null}
		</>
	);
}
