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
import { SignOutFooter } from "../pages/SignOutFooter.js";
import { StandalonePage } from "../pages/StandalonePage.js";
import { projectDownloadUrl, useProjects } from "../projects/queries.js";
import { useMe } from "../useMe.js";
import "./course-closed.css";

/** How often the workspace is read while it starts for a download. */
export const START_POLL_MS = 2000;

/** How long a download waits for the workspace to start before giving up. */
export const START_TIMEOUT_MS = 5 * 60_000;

const START_FAILED: Failure = {
	title: "Your workspace could not start",
	detail: "Try the download again in a few minutes.",
};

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
	const ensured = useEnsureWorkspace(postCourse);
	const workspaceId = ensured.data?.id ?? "";
	const [pending, setPending] = useState<Pending | null>(null);
	const [failure, setFailure] = useState<Failure | null>(null);
	const [done, setDone] = useState("");
	const known = workspaceId !== "";
	const workspace = useQuery({
		queryKey: ["workspace", workspaceId, "post-course"],
		enabled: known,
		queryFn: () => request(Workspace, `/workspaces/${workspaceId}`),
	});
	const state = workspace.data?.state ?? ensured.data?.state;
	const active = useProjects(workspaceId, "active", known);
	const archived = useProjects(workspaceId, "archived", known);
	// Stops a start that is still waiting once the page goes away.
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	useEffect(() => {
		if (postCourse) heading.current?.focus();
	}, [postCourse]);

	/**
	 * Asks the workspace to start and reads it until it runs. An error counts
	 * only once the workspace has moved since the request, so a stale error
	 * from before the start is not taken for its answer.
	 */
	async function startAndWait(deadline: number): Promise<boolean> {
		let moved = state !== "error";
		if (state === undefined || NEEDS_START.includes(state)) {
			await request(z.unknown(), `/workspaces/${workspaceId}/start`, {
				method: "POST",
			});
		}
		for (;;) {
			const { data } = await workspace.refetch();
			if (!mounted.current) return false;
			if (data?.state === "running") return true;
			if (data?.state === "error" && moved) return false;
			if (data && data.state !== "error") moved = true;
			if (Date.now() > deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
		}
	}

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

	async function choose(project: Project) {
		if (pending) return;
		setFailure(null);
		setDone("");
		if (state !== "running") {
			const deadline = Date.now() + START_TIMEOUT_MS;
			setPending({ project, phase: "starting" });
			const up = await startAndWait(deadline).catch(() => false);
			if (!mounted.current) return;
			if (!up) {
				setPending(null);
				setFailure(START_FAILED);
				return;
			}
		}
		await download(project);
	}

	if (me.status === "loading") return <div className="pk-root" aria-busy="true" />;
	if (me.status !== "authenticated") return <Navigate to="/" replace />;
	// Reopened, or another course opened: back to the full workspace.
	if (!me.user.postCourse) return <Navigate to="/" replace />;

	const waiting = (project: Project) =>
		pending !== null && pending.project.id !== project.id;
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
									// One download at a time; the others wait, visibly.
									aria-disabled={waiting(project) ? true : undefined}
									className={
										waiting(project) ? "cursor-not-allowed opacity-60" : undefined
									}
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
			<SignOutFooter />
		</StandalonePage>
	);
}
