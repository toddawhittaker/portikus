import { type Project, Workspace, type WorkspaceState } from "@portikus/contracts";
import { Button, Skeleton } from "@portikus/ui";
import { useQuery } from "@tanstack/react-query";
import { Navigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { request } from "../api/request.js";
import { useEnsureWorkspace } from "../api/workspace.js";
import { downloadErrorToast } from "../files/errors.js";
import { downloadCheckUrl, startDownload } from "../files/queries.js";
import { StandalonePage } from "../pages/StandalonePage.js";
import { projectDownloadUrl, useProjects } from "../projects/queries.js";
import { useMe } from "../useMe.js";
import "./course-closed.css";

/** How often the workspace is read while it starts for a download. */
export const START_POLL_MS = 2000;

/** States a start request moves on; the others are already on their way up. */
const NEEDS_START: readonly WorkspaceState[] = ["stopped", "stopping", "error"];

/** A download in progress: the workspace starting for it, or the zip on its way. */
type Pending = { project: Project; phase: "starting" | "downloading" };

/** What went wrong, in the pattern of the download toasts (SPEC.md section 28). */
type Failure = { title: ReactNode; detail?: ReactNode };

/** The status line for a download in progress. */
export function pendingText(pending: Pending | null): string {
	if (!pending) return "";
	return pending.phase === "starting"
		? `Starting your workspace to download ${pending.project.name}. This can take a minute.`
		: `Preparing ${pending.project.name}. Your browser saves the zip file when it is ready.`;
}

/**
 * The post-course view (SPEC.md section 5.2): a student whose courses are
 * all closed can only list their projects, active and archived, and download
 * each as a zip. The workspace starts in the background when a download
 * needs it. No terminal, editor, agent, chat or preview is linked from here,
 * and the API refuses them anyway.
 */
export function CourseClosedPage() {
	const me = useMe();
	const postCourse = me.status === "authenticated" && me.user.postCourse;
	const heading = useRef<HTMLHeadingElement>(null);
	const signOutForm = useRef<HTMLFormElement>(null);
	const ensured = useEnsureWorkspace(postCourse);
	const workspaceId = ensured.data?.id ?? "";
	const [pending, setPending] = useState<Pending | null>(null);
	const [failure, setFailure] = useState<Failure | null>(null);
	const [done, setDone] = useState("");
	const starting = pending?.phase === "starting";
	const workspace = useQuery({
		queryKey: ["workspace", workspaceId, "post-course"],
		enabled: workspaceId !== "",
		queryFn: () => request(Workspace, `/workspaces/${workspaceId}`),
		refetchInterval: starting ? START_POLL_MS : false,
	});
	const state = workspace.data?.state ?? ensured.data?.state;
	const active = useProjects(workspaceId, "active");
	const archived = useProjects(workspaceId, "archived");

	useEffect(() => {
		if (postCourse) heading.current?.focus();
	}, [postCourse]);

	async function download(project: Project) {
		setPending({ project, phase: "downloading" });
		try {
			await startDownload(
				projectDownloadUrl(workspaceId, project.id),
				downloadCheckUrl(workspaceId, project.id, ""),
				`${project.slug}.zip`,
			);
			setDone(`The download of ${project.name} has started.`);
		} catch (error) {
			const toast = downloadErrorToast(error);
			setFailure({ title: toast.title, detail: toast.children });
		} finally {
			setPending(null);
		}
	}

	// The workspace came up for the download that asked for it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: download is a new function each render; the state change is the trigger.
	useEffect(() => {
		if (pending?.phase !== "starting") return;
		if (state === "running") void download(pending.project);
		else if (state === "error" && workspace.data?.desiredState === "running") {
			setPending(null);
			setFailure({
				title: "Your workspace could not start",
				detail: "Try the download again in a few minutes.",
			});
		}
	}, [pending, state, workspace.data?.desiredState]);

	async function choose(project: Project) {
		if (pending) return;
		setFailure(null);
		setDone("");
		if (state === "running") return download(project);
		setPending({ project, phase: "starting" });
		try {
			if (state === undefined || NEEDS_START.includes(state)) {
				await request(z.unknown(), `/workspaces/${workspaceId}/start`, {
					method: "POST",
				});
			}
			await workspace.refetch();
		} catch {
			setPending(null);
			setFailure({
				title: "Your workspace could not start",
				detail: "Try the download again in a few minutes.",
			});
		}
	}

	if (me.status === "loading") return <div className="pk-root" aria-busy="true" />;
	if (me.status !== "authenticated") return <Navigate to="/" replace />;
	// Reopened, or another course opened: back to the full workspace.
	if (!me.user.postCourse) return <Navigate to="/" replace />;

	const projects =
		active.data && archived.data ? [...active.data, ...archived.data] : undefined;
	const listFailed = ensured.isError || active.isError || archived.isError;

	return (
		<StandalonePage title="Course closed" testId="page-course-closed">
			<div className="flex flex-col gap-2">
				<h1 id="page-title" className="pk-text-display" tabIndex={-1} ref={heading}>
					Your course has ended
				</h1>
				<p className="pk-text-body m-0">
					Your course is closed, so Portikus now only lets you download your projects.
					Download each one as a zip file to keep your work.
				</p>
			</div>
			<section className="flex flex-col gap-3" aria-labelledby="course-closed-projects">
				<h2 className="pk-text-heading m-0" id="course-closed-projects">
					Your projects
				</h2>
				{listFailed ? (
					<p className="pk-text-body m-0 text-status-error" role="alert">
						Portikus could not list your projects. Reload the page to try again.
					</p>
				) : !projects ? (
					<Skeleton variant="block" height={96} />
				) : projects.length === 0 ? (
					<p className="pk-text-body pk-muted m-0" data-testid="course-closed-empty">
						You have no projects to download.
					</p>
				) : (
					<ul className="pk-closed-projects" data-testid="course-closed-projects">
						{projects.map((project) => (
							<li key={project.id} className="pk-closed-project">
								<span className="min-w-0">
									<span className="pk-text-body block font-semibold">
										{project.name}
									</span>
									{project.state === "archived" ? (
										<span className="pk-text-caption pk-muted block">Archived</span>
									) : null}
								</span>
								<Button
									variant="secondary"
									iconStart="download"
									loading={pending?.project.id === project.id}
									onClick={() => void choose(project)}
								>
									Download <span className="sr-only">{project.name}</span>
								</Button>
							</li>
						))}
					</ul>
				)}
				<p
					className="pk-text-body m-0 empty:-mt-3"
					role="status"
					data-testid="course-closed-status"
				>
					{pending ? pendingText(pending) : done}
				</p>
				{failure ? (
					<p
						className="pk-text-body m-0 text-status-error"
						role="alert"
						data-testid="course-closed-error"
					>
						<strong className="block">{failure.title}</strong>
						{failure.detail}
					</p>
				) : null}
			</section>
			<p className="pk-text-compact pk-muted m-0">
				If your course should still be open, ask your instructor.
			</p>
			<hr className="pk-divider" />
			<div className="pk-actions">
				<Button
					variant="secondary"
					iconStart="sign-out"
					onClick={() => signOutForm.current?.requestSubmit()}
				>
					Sign out
				</Button>
			</div>
			<form ref={signOutForm} method="post" action="/auth/logout" className="hidden" />
		</StandalonePage>
	);
}
