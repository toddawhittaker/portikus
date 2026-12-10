import { Button, EmptyState } from "@portikus/ui";
import { Navigate, useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import { type CreateMode, CreateProjectDialog } from "./CreateProjectDialog.js";
import { useProjects } from "./queries.js";

function lastProjectKey(workspaceId: string): string {
	return `portikus.lastProject.${workspaceId}`;
}

/** Remembers the project opened in this browser; blocked storage just forgets it. */
export function rememberProject(workspaceId: string, projectId: string): void {
	try {
		localStorage.setItem(lastProjectKey(workspaceId), projectId);
	} catch {
		// Storage can be blocked; the next visit opens the first project instead.
	}
}

function rememberedProject(workspaceId: string): string | null {
	try {
		return localStorage.getItem(lastProjectKey(workspaceId));
	} catch {
		return null;
	}
}

/**
 * The project `/workspaces/$id` opens: the one last opened in this browser while
 * it is still active, else the first (SPEC.md §7.2).
 */
export function projectToOpen<T extends { id: string }>(
	workspaceId: string,
	projects: readonly T[],
): T | undefined {
	const remembered = rememberedProject(workspaceId);
	return projects.find((item) => item.id === remembered) ?? projects[0];
}

/**
 * `/workspaces/$id` with no project chosen: open the last project opened here,
 * else the first active project, or invite the student to make one (SPEC.md §7.2).
 */
export function ProjectIndex() {
	const { id } = useParams({ from: "/workspaces/$id" });
	const projects = useProjects(id, "active");

	if (projects.isPending) return <div className="flex-1" aria-busy="true" />;

	const target = projectToOpen(id, projects.data ?? []);
	if (target) {
		return (
			<Navigate
				to="/workspaces/$id/projects/$projectId"
				params={{ id, projectId: target.id }}
				replace
			/>
		);
	}
	return <EmptyProjects workspaceId={id} />;
}

function EmptyProjects({ workspaceId }: { workspaceId: string }) {
	const navigate = useNavigate();
	const [mode, setMode] = useState<CreateMode | null>(null);

	return (
		<div
			className="flex flex-1 items-center justify-center p-10"
			data-testid="empty-projects"
		>
			<EmptyState
				icon="folder"
				title="Create your first project"
				actions={
					<>
						<Button variant="primary" onClick={() => setMode("new")}>
							New project
						</Button>
						<Button variant="secondary" onClick={() => setMode("clone")}>
							Clone repository
						</Button>
					</>
				}
			>
				Projects live in ~/projects in your workspace. Everything you make here stays
				there.
			</EmptyState>
			{mode && (
				<CreateProjectDialog
					workspaceId={workspaceId}
					mode={mode}
					onClose={() => setMode(null)}
					onCreated={(project) => {
						setMode(null);
						void navigate({
							to: "/workspaces/$id/projects/$projectId",
							params: { id: workspaceId, projectId: project.id },
						});
					}}
				/>
			)}
		</div>
	);
}
