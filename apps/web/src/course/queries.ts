import {
	AgentUsageResponse,
	type AgentUsageWindow,
	CourseCloseResponse,
	CourseMembersResponse,
	type CourseProfile,
	CourseProfileResponse,
	CoursesResponse,
	RosterSyncResponse,
} from "@portikus/contracts";
import {
	keepPreviousData,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { request, sendJson } from "../api/request.js";

/** The courses the caller teaches; empty for everyone else. */
export function useCourses() {
	return useQuery({
		queryKey: ["courses"],
		queryFn: () => request(CoursesResponse, "/courses"),
	});
}

export function useCourseMembers(courseId: string) {
	return useQuery({
		queryKey: ["courses", courseId, "members"],
		queryFn: () => request(CourseMembersResponse, `/courses/${courseId}/members`),
		// Instructors switch tabs a lot; a read-only roster need not refetch each time.
		refetchOnWindowFocus: false,
	});
}

/** Asks the learning system for the member list; the roster and the member rows refresh after. */
export function useSyncRoster(courseId: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: () =>
			request(RosterSyncResponse, `/courses/${courseId}/roster/sync`, {
				method: "POST",
			}),
		onSuccess: (sync) => {
			client.setQueryData<CourseMembersResponse>(
				["courses", courseId, "members"],
				(old) => old && { ...old, roster: sync.roster },
			);
			return client.invalidateQueries({ queryKey: ["courses", courseId, "members"] });
		},
	});
}

/** Coding-agent totals for the course's members over the last `days` days. */
export function useCourseAgentUsage(courseId: string, days: AgentUsageWindow) {
	return useQuery({
		queryKey: ["courses", courseId, "agent-usage", days],
		queryFn: () =>
			request(AgentUsageResponse, `/courses/${courseId}/agent-usage?days=${days}`),
		placeholderData: keepPreviousData,
		refetchOnWindowFocus: false,
	});
}

/** Sets the profile of a course the caller teaches; the cached course list takes the saved value. */
export function useSetCourseProfile(courseId: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (profile: CourseProfile) =>
			sendJson(
				CourseProfileResponse,
				`/courses/${courseId}/profile`,
				{ profile },
				"PUT",
			),
		onSuccess: (saved) => {
			client.setQueryData<CoursesResponse>(["courses"], (old) =>
				old?.map((course) =>
					course.id === saved.id ? { ...course, profile: saved.profile } : course,
				),
			);
		},
	});
}

/**
 * Removes one member. The row stays, marked removed, because the removal
 * holds through later launches until it is lifted (SPEC.md section 5.2).
 */
export function useRemoveMember(courseId: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (userId: string) =>
			request(z.unknown(), `/courses/${courseId}/members/${userId}/remove`, {
				method: "POST",
			}),
		onSuccess: (_body, userId) => {
			const removedAt = new Date().toISOString();
			client.setQueryData<CourseMembersResponse>(
				["courses", courseId, "members"],
				(old) =>
					old && {
						...old,
						members: old.members.map((member) =>
							member.status === "active" && member.userId === userId
								? {
										status: "removed" as const,
										userId,
										displayName: member.displayName,
										role: member.role,
										lastLaunchAt: null,
										workspaceState: null,
										removedAt,
									}
								: member,
						),
					},
			);
		},
	});
}

/**
 * Lifts a removal: the row leaves the list until they open Portikus from the
 * course again, or comes back as not started when the roster lists them.
 */
export function useLiftRemoval(courseId: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (userId: string) =>
			request(z.unknown(), `/courses/${courseId}/members/${userId}/lift`, {
				method: "POST",
			}),
		onSuccess: (_body, userId) => {
			client.setQueryData<CourseMembersResponse>(
				["courses", courseId, "members"],
				(old) =>
					old && {
						...old,
						members: old.members.filter(
							(member) => !(member.status === "removed" && member.userId === userId),
						),
					},
			);
			return client.invalidateQueries({ queryKey: ["courses", courseId, "members"] });
		},
	});
}

/** Closes or reopens a course the caller teaches; the page and the course list take the new state. */
export function useSetCourseClosed(courseId: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (close: boolean) =>
			request(
				CourseCloseResponse,
				`/courses/${courseId}/${close ? "close" : "reopen"}`,
				{ method: "POST" },
			),
		onSuccess: (saved) => {
			client.setQueryData<CourseMembersResponse>(
				["courses", courseId, "members"],
				(old) => old && { ...old, course: { ...old.course, closedAt: saved.closedAt } },
			);
			client.setQueryData<CoursesResponse>(["courses"], (old) =>
				old?.map((course) =>
					course.id === saved.id ? { ...course, closedAt: saved.closedAt } : course,
				),
			);
		},
	});
}
