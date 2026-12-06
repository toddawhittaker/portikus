import {
	type CreateProjectRequest,
	Project,
	ProjectList,
	ProjectShareStatus,
	type ProjectState,
	ProjectTemplateList,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { request } from "../api/request.js";
import { postOperation, useHandOffOnClose } from "./operations.js";

const base = (workspaceId: string) => `/workspaces/${workspaceId}/projects`;

const projectKeys = {
	list: (workspaceId: string, state: ProjectState) =>
		["projects", workspaceId, state] as const,
	templates: (workspaceId: string) => ["project-templates", workspaceId] as const,
};

/**
 * The active or archived projects of one workspace (SPEC.md §7.4). Polled so a
 * directory made in a terminal is discovered without any UI action (§7.6);
 * React Query pauses the polling while the tab is hidden.
 */
export function useProjects(
	workspaceId: string,
	state: ProjectState = "active",
	enabled = true,
) {
	return useQuery({
		queryKey: projectKeys.list(workspaceId, state),
		enabled,
		refetchInterval: 10_000,
		queryFn: async () =>
			(await request(ProjectList, `${base(workspaceId)}?state=${state}`)).projects,
	});
}

/** The templates an administrator configured; empty hides the option. */
export function useProjectTemplates(workspaceId: string) {
	return useQuery({
		queryKey: projectKeys.templates(workspaceId),
		staleTime: Number.POSITIVE_INFINITY,
		queryFn: async () =>
			(await request(ProjectTemplateList, `${base(workspaceId)}/templates`)).templates,
	});
}

/** Both lists change after almost every operation, so both are refetched. */
function useInvalidateProjects(workspaceId: string) {
	const client = useQueryClient();
	return () => {
		void client.invalidateQueries({ queryKey: ["projects", workspaceId] });
	};
}

function json(method: string, body: unknown): RequestInit {
	return {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	};
}

export function useCreateProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	const follow = useHandOffOnClose(workspaceId);
	return useMutation({
		mutationFn: async (body: CreateProjectRequest) => {
			const run = follow();
			try {
				return Project.parse(
					await postOperation(workspaceId, base(workspaceId), body, run),
				);
			} finally {
				run.finish();
			}
		},
		onSuccess: invalidate,
	});
}

export function useRenameProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	return useMutation({
		mutationFn: ({ projectId, name }: { projectId: string; name: string }) =>
			request(Project, `${base(workspaceId)}/${projectId}`, json("PATCH", { name })),
		onSuccess: invalidate,
	});
}

export function useDuplicateProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	const follow = useHandOffOnClose(workspaceId);
	return useMutation({
		mutationFn: async ({ projectId, name }: { projectId: string; name: string }) => {
			const run = follow();
			try {
				return Project.parse(
					await postOperation(
						workspaceId,
						`${base(workspaceId)}/${projectId}/duplicate`,
						{ name },
						run,
					),
				);
			} finally {
				run.finish();
			}
		},
		onSuccess: invalidate,
	});
}

export function useGitInitProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	return useMutation({
		mutationFn: (projectId: string) =>
			request(Project, `${base(workspaceId)}/${projectId}/git-init`, {
				method: "POST",
			}),
		onSuccess: invalidate,
	});
}

export function useArchiveProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	return useMutation({
		mutationFn: (projectId: string) =>
			request(
				Project,
				`${base(workspaceId)}/${projectId}`,
				json("PATCH", { state: "archived" }),
			),
		onSuccess: invalidate,
	});
}

export function useUnarchiveProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	return useMutation({
		mutationFn: (projectId: string) =>
			request(
				Project,
				`${base(workspaceId)}/${projectId}`,
				json("PATCH", { state: "active" }),
			),
		onSuccess: invalidate,
	});
}

/** Deleting answers 204, so nothing comes back to parse. */
export function useDeleteProject(workspaceId: string) {
	const invalidate = useInvalidateProjects(workspaceId);
	return useMutation({
		mutationFn: ({ projectId, slug }: { projectId: string; slug: string }) =>
			request(
				z.undefined(),
				`${base(workspaceId)}/${projectId}`,
				json("DELETE", { slug }),
			),
		onSuccess: invalidate,
	});
}

/**
 * The URL of a project's zip. The menu links to it with a download
 * attribute, so the browser streams the file to disk itself. The gateway
 * exempts this path from the single-page app routing.
 */
export function projectDownloadUrl(workspaceId: string, projectId: string): string {
	return `${base(workspaceId)}/${projectId}/download`;
}

const shareKey = (workspaceId: string, projectId: string) =>
	["project-share", workspaceId, projectId] as const;

const shareUrl = (workspaceId: string, projectId: string) =>
	`${base(workspaceId)}/${projectId}/share`;

/**
 * Whether a project is shared and who has looked (SPEC.md §5.2), for the share
 * dialog. It polls so a new viewer shows up; the row badge reads the project
 * list instead.
 */
export function useProjectShare(workspaceId: string, projectId: string) {
	return useQuery({
		queryKey: shareKey(workspaceId, projectId),
		refetchInterval: 15_000,
		queryFn: () => request(ProjectShareStatus, shareUrl(workspaceId, projectId)),
	});
}

/**
 * The answer is the new status, so the cache takes it as it is. The project
 * list carries the row's "Shared" tag, so it is refetched too.
 */
export function useChangeProjectShare(workspaceId: string, projectId: string) {
	const client = useQueryClient();
	const invalidate = useInvalidateProjects(workspaceId);
	return useMutation({
		mutationFn: (change: { action: "start"; courseId: string } | { action: "stop" }) =>
			request(
				ProjectShareStatus,
				change.action === "start"
					? shareUrl(workspaceId, projectId)
					: `${shareUrl(workspaceId, projectId)}/stop`,
				change.action === "start"
					? json("POST", { courseId: change.courseId })
					: { method: "POST" },
			),
		onSuccess: (status) => {
			client.setQueryData(shareKey(workspaceId, projectId), status);
			invalidate();
		},
	});
}
