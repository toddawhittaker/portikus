import {
	ACCOUNT_CONFLICT_PATH,
	CodingAgentSubagent,
	LinkError,
	NOT_INVITED_PATH,
	ProjectPath,
	TerminalId,
} from "@portikus/contracts";
import {
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	redirect,
	type SearchSchemaInput,
	useNavigate,
	useParams,
	useRouterState,
} from "@tanstack/react-router";
import { type ComponentType, lazy, type ReactNode, Suspense, useEffect } from "react";
import { AcceptableUsePage } from "./acceptable-use/AcceptableUsePage.js";
import { sanitizeLogSearch } from "./admin/logs/filters.js";
import {
	ADMIN_HELP_TAB,
	adminTabFromLegacy,
	DEFAULT_ADMIN_TAB,
	isAdminTab,
} from "./admin/tabs.js";
import { LinkPage } from "./link/LinkPage.js";
import { LinkStartPage } from "./link/LinkStartPage.js";
import { useLinkedReload } from "./link/useLinkedReload.js";
import { UUID } from "./links.js";
import { AccountConflict } from "./pages/AccountConflict.js";
import { AdministratorsOnly } from "./pages/AdministratorsOnly.js";
import { NotAuthorized } from "./pages/NotAuthorized.js";
import { NotFound } from "./pages/NotFound.js";
import { NotInvited } from "./pages/NotInvited.js";
import { SessionEnded } from "./pages/SessionEnded.js";
import { SignIn } from "./pages/SignIn.js";
import { Unlinked } from "./pages/Unlinked.js";
import { ChangePasswordPage } from "./password/ChangePasswordPage.js";
import { ForgotPasswordPage } from "./password/ForgotPasswordPage.js";
import { ResetPasswordPage } from "./password/ResetPasswordPage.js";
import { OpenPreviewPage } from "./preview/OpenPreviewPage.js";
import { ProjectIndex, rememberProject } from "./projects/ProjectIndex.js";
import { useProjects } from "./projects/queries.js";
import { SecondFactorPage } from "./second-factor/SecondFactorPage.js";
import { COURSE_CLOSED_PATH, gatePath, STAFF_ONLY_PATH, useMe } from "./useMe.js";
import { WorkspacePage } from "./WorkspacePage.js";
import { WorkArea } from "./work/WorkArea.js";

// Pages most people never open load on first visit, keeping the shell's
// first load small (SPEC.md section 25.1).
// A file gone after a deploy reloads the page through shell/reloadOnStaleChunk.ts.
const AdminPage = lazyPage(
	() => import("./admin/AdminPage.js"),
	(module) => module.AdminPage,
);
const CourseListPage = lazyPage(
	() => import("./course/CourseList.js"),
	(module) => module.CourseListPage,
);
const CourseMembersPage = lazyPage(
	() => import("./course/CoursePage.js"),
	(module) => module.CourseMembersPage,
);
const SharedProjectPage = lazyPage(
	() => import("./course/SharedProjectPage.js"),
	(module) => module.SharedProjectPage,
);
const LiveHelpPage = lazyPage(
	() => import("./course/live/LiveHelpPage.js"),
	(module) => module.LiveHelpPage,
);
// Its own file, so xterm.js loads only when a session is opened.
const LiveSessionPage = lazyPage(
	() => import("./course/live/LiveSessionPage.js"),
	(module) => module.LiveSessionPage,
);
const StaffOnlyPage = lazyPage(
	() => import("./staff-only/StaffOnlyPage.js"),
	(module) => module.StaffOnlyPage,
);
const CourseClosedPage = lazyPage(
	() => import("./course-closed/CourseClosedPage.js"),
	(module) => module.CourseClosedPage,
);
const HelpPage = lazyPage(
	() => import("./help/HelpPage.js"),
	(module) => module.HelpPage,
);

/**
 * A lazy page that keeps loading while a stale chunk reloads the page: Vite
 * resolves the import with undefined once that reload has taken over, and
 * reading a page from it would flash the router's error page first.
 */
export function lazyPage<M>(
	load: () => Promise<M | undefined>,
	pick: (module: M) => ComponentType,
) {
	return lazy(() =>
		load().then((module) =>
			module === undefined ? new Promise<never>(() => {}) : { default: pick(module) },
		),
	);
}

/** The same quiet, busy page a signed-in screen shows while it loads. */
function Lazy({ children }: { children: ReactNode }) {
	return (
		<Suspense fallback={<div className="pk-root" aria-busy="true" />}>
			{children}
		</Suspense>
	);
}

const rootRoute = createRootRoute({
	component: function Root() {
		useLinkedReload();
		const me = useMe();
		const navigate = useNavigate();
		const pathname = useRouterState({ select: (state) => state.location.pathname });
		// The server refuses everything else anyway (SPEC.md section 5.3).
		const gate = gatePath(me);
		const sendAway = gate !== null && pathname !== gate;
		useEffect(() => {
			if (sendAway && gate) void navigate({ to: gate, replace: true });
		}, [sendAway, gate, navigate]);
		if (sendAway) return <div className="pk-root" aria-busy="true" />;
		return <Outlet />;
	},
	notFoundComponent: NotFound,
});

/** A course launch carries the id of the starter to create (SPEC.md §7.2). */
function starterSearch(search: Record<string, unknown> & SearchSchemaInput): {
	starter?: string;
} {
	return typeof search.starter === "string" ? { starter: search.starter } : {};
}

const indexRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/",
	validateSearch: starterSearch,
	component: SignIn,
});

const sessionEndedRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/session-ended",
	component: SessionEnded,
});

const changePasswordRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/change-password",
	component: ChangePasswordPage,
});

const secondFactorRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/second-factor",
	component: SecondFactorPage,
});

const acceptableUseRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/acceptable-use",
	component: AcceptableUsePage,
});

/** A student whose courses are all closed downloads their projects here (SPEC.md section 5.2). */
const courseClosedRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: COURSE_CLOSED_PATH,
	component: () => (
		<Lazy>
			<CourseClosedPage />
		</Lazy>
	),
});

/** A student meets only this page while the site is staff only (SPEC.md section 5.1). */
const staffOnlyRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: STAFF_ONLY_PATH,
	component: () => (
		<Lazy>
			<StaffOnlyPage />
		</Lazy>
	),
});

const unlinkedRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/unlinked",
	component: Unlinked,
});

const notAuthorizedRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/not-authorized",
	component: NotAuthorized,
});

const administratorsOnlyRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/for-administrators",
	component: AdministratorsOnly,
});

const notInvitedRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: NOT_INVITED_PATH,
	component: NotInvited,
});

const accountConflictRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: ACCOUNT_CONFLICT_PATH,
	component: AccountConflict,
});

/** Forgotten password by email; both pages work signed out (SPEC.md section 5.3). */
const forgotPasswordRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/forgot-password",
	component: ForgotPasswordPage,
});

const resetPasswordRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/reset-password",
	component: ResetPasswordPage,
});

/** The SSO sign-in lands here to confirm a link (ADR 0026). */
const linkRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/link",
	validateSearch: (search: Record<string, unknown> & SearchSchemaInput) => ({
		error: LinkError.safeParse(search.error).data,
	}),
	component: function LinkScreen() {
		return <LinkPage error={linkRoute.useSearch().error} />;
	},
});

/** Settings opens this in a new tab to start a link (ADR 0026). */
const linkStartRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/link/start",
	component: LinkStartPage,
});

function safeUuid(value: unknown): string | undefined {
	return typeof value === "string" && UUID.test(value) ? value : undefined;
}

/**
 * The admin page's search: `workspace`, `user` and `action` are the Audit
 * tab's filters; the Logs tab shares `workspace` and `user` and adds
 * `level`, `service`, `since`, `until` and `q` (SPEC.md section 24.11).
 */
function adminSearch(search: Record<string, unknown>) {
	return {
		workspace: safeUuid(search.workspace),
		user: safeUuid(search.user),
		action:
			typeof search.action === "string" &&
			search.action.length > 0 &&
			search.action.length <= 100
				? search.action
				: undefined,
		...sanitizeLogSearch(search),
	};
}

/**
 * `/admin` opens the first tab. An older `/admin?tab=<x>` link moves to
 * `/admin/<x>` with its other search keys kept (SPEC.md section 20.1).
 */
const adminIndexRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/admin",
	validateSearch: (search: Record<string, unknown> & SearchSchemaInput) => search,
	beforeLoad: ({ search }) => {
		const { tab, ...rest } = search;
		throw redirect({
			to: "/admin/$tab",
			params: { tab: adminTabFromLegacy(tab) },
			search: adminSearch(rest),
			replace: true,
		});
	},
});

/**
 * Each admin tab has its own path, so the back button moves between tabs.
 * `/admin/help` is the administrator help, shown under the same tabs.
 */
const adminRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/admin/$tab",
	validateSearch: (search: Record<string, unknown> & SearchSchemaInput) =>
		adminSearch(search),
	beforeLoad: ({ params, search }) => {
		if (isAdminTab(params.tab) || params.tab === ADMIN_HELP_TAB) return;
		throw redirect({
			to: "/admin/$tab",
			params: { tab: DEFAULT_ADMIN_TAB },
			search,
			replace: true,
		});
	},
	component: () => (
		<Lazy>
			<AdminPage />
		</Lazy>
	),
});

/** An instructor's read-only Course page. */
const courseRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/course",
	component: () => (
		<Lazy>
			<CourseListPage />
		</Lazy>
	),
});

const courseMembersRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/course/$courseId",
	component: () => (
		<Lazy>
			<CourseMembersPage />
		</Lazy>
	),
});

/** A project a student shared with this course's instructors (ADR 0057). */
const sharedProjectRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/course/$courseId/shares/$projectId",
	component: () => (
		<Lazy>
			<SharedProjectPage />
		</Lazy>
	),
});

/** The live help sessions students opened with this instructor (ADR 0063). */
const liveHelpRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/course/$courseId/live",
	component: () => (
		<Lazy>
			<LiveHelpPage />
		</Lazy>
	),
});

const liveSessionRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/course/$courseId/live/$sessionId",
	component: () => (
		<Lazy>
			<LiveSessionPage />
		</Lazy>
	),
});

/** The workspace help; the instructor part shows by role or teaching. */
const helpRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/help",
	component: () => (
		<Lazy>
			<HelpPage />
		</Lazy>
	),
});

/** The shell: header, three panes and status bar. Its children fill the centre. */
const workspaceRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/workspaces/$id",
	validateSearch: starterSearch,
	component: WorkspacePage,
});

const workspaceIndexRoute = createRoute({
	getParentRoute: () => workspaceRoute,
	path: "/",
	component: ProjectIndex,
});

/**
 * A file path from a link is only ever a path inside the project (SPEC.md
 * §24.6); anything else opens nothing rather than being sent to the agent.
 */
function safePath(value: unknown): string | undefined {
	const parsed = ProjectPath.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/**
 * A port from a link is any TCP port; the API alone decides whether it may be
 * previewed, and the Preview tab shows its refusal (SPEC.md §14.7).
 */
function safePort(value: unknown): number | undefined {
	const port = Number(value);
	return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** A terminal id from a link names the tab to select; anything else selects nothing. */
function safeTerminalId(value: unknown): string | undefined {
	const parsed = TerminalId.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/** A subagent's tool call id from a link, in the contract's own shape. */
function safeToolId(value: unknown): string | undefined {
	const parsed = CodingAgentSubagent.shape.id.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/** A line number from a link is a whole line, counted from one. */
function safeLine(value: unknown): number | undefined {
	const line = Number(value);
	return Number.isInteger(line) && line >= 1 ? line : undefined;
}

const projectRoute = createRoute({
	getParentRoute: () => workspaceRoute,
	path: "/projects/$projectId",
	// `open` and `line` carry "open this file here", which is where the files
	// route and a terminal link land (SPEC.md §14.9).
	// SearchSchemaInput keeps both parameters optional, so every other link to
	// a project stays a plain link.
	validateSearch: (search: Record<string, unknown> & SearchSchemaInput) => ({
		open: safePath(search.open),
		line: safeLine(search.line),
		preview: safePort(search.preview),
		// An agent row in the project list selects its tab and, in a chat, shows
		// the subagent's tool row (SPEC.md §8.2).
		tab: safeTerminalId(search.tab),
		subagent: safeToolId(search.subagent),
	}),
	component: ProjectScreen,
});

function ProjectScreen() {
	const { id, projectId } = useParams({ from: "/workspaces/$id/projects/$projectId" });
	const { open, line, preview, tab, subagent } = projectRoute.useSearch();
	const navigate = useNavigate();
	const projects = useProjects(id, "active");
	const project = projects.data?.find((item) => item.id === projectId);
	const openedId = project?.id;
	useEffect(() => {
		if (openedId) rememberProject(id, openedId);
	}, [id, openedId]);
	if (!project) return <div className="flex-1" aria-busy="true" />;
	return (
		<WorkArea
			workspaceId={id}
			projectId={project.id}
			projectPath={project.path}
			openPath={open}
			openLine={line}
			openPreviewPort={preview}
			onOpenedFromUrl={() =>
				void navigate({
					to: "/workspaces/$id/projects/$projectId",
					params: { id, projectId },
					search: (previous) => ({
						...previous,
						open: undefined,
						line: undefined,
						preview: undefined,
					}),
					replace: true,
				})
			}
			selectTerminalId={tab}
			revealToolId={subagent}
			onSelectedFromUrl={() =>
				void navigate({
					to: "/workspaces/$id/projects/$projectId",
					params: { id, projectId },
					search: (previous) => ({ ...previous, tab: undefined, subagent: undefined }),
					replace: true,
				})
			}
		/>
	);
}

/**
 * `?path=&line=` opens one file at one line (SPEC.md §14.9). It is the
 * project screen with an instruction, so it hands straight over to that
 * route and lets the work area open the tab.
 */
const filesRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/workspaces/$id/projects/$projectId/files",
	validateSearch: (search: Record<string, unknown>) => ({
		path: safePath(search.path),
		line: safeLine(search.line),
	}),
	beforeLoad: ({ params, search }) => {
		throw redirect({
			to: "/workspaces/$id/projects/$projectId",
			params,
			search: { open: search.path, line: search.line },
			replace: true,
		});
	},
});

/**
 * `/preview/<port>` is the project screen with an instruction, the way the
 * files route is: it hands over and lets the work area open the tab
 * (SPEC.md §14.6, §14.9).
 */
const previewRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/workspaces/$id/projects/$projectId/preview/$port",
	beforeLoad: ({ params }) => {
		throw redirect({
			to: "/workspaces/$id/projects/$projectId",
			params: { id: params.id, projectId: params.projectId },
			search: { preview: safePort(params.port) },
			replace: true,
		});
	},
});

/** The same preview in a tab of its own (BROWSER-HANDLING.md §7.2). */
const openPreviewRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/workspaces/$id/preview/$port/open",
	component: function OpenPreview() {
		const params = useParams({ from: "/workspaces/$id/preview/$port/open" });
		return <OpenPreviewPage workspaceId={params.id} port={safePort(params.port)} />;
	},
});

export const routeTree = rootRoute.addChildren([
	indexRoute,
	sessionEndedRoute,
	notAuthorizedRoute,
	administratorsOnlyRoute,
	notInvitedRoute,
	accountConflictRoute,
	forgotPasswordRoute,
	resetPasswordRoute,
	changePasswordRoute,
	secondFactorRoute,
	acceptableUseRoute,
	courseClosedRoute,
	staffOnlyRoute,
	unlinkedRoute,
	linkRoute,
	linkStartRoute,
	adminIndexRoute,
	adminRoute,
	courseRoute,
	courseMembersRoute,
	sharedProjectRoute,
	liveHelpRoute,
	liveSessionRoute,
	helpRoute,
	workspaceRoute.addChildren([workspaceIndexRoute, projectRoute]),
	filesRoute,
	previewRoute,
	openPreviewRoute,
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}
