import {
	AdminCoursesResponse,
	AdminSignin,
	CourseCloseResponse,
	type CourseProfile,
	CourseProfileResponse,
	CourseRemovalsResponse,
	isJobActive,
	type LdapCarryOver,
	LdapCarryOverResponse,
	SITE_JOB_STALE_MS,
	type SigninSettings,
	SiteJobView,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { request, sendJson } from "../../api/request.js";

const signinKey = ["admin", "signin"] as const;

/** The browser is sent here, so only https is accepted; plain http only on loopback, where development and e2e run their mock provider. */
function isSafeProviderUrl(value: string): boolean {
	if (!URL.canParse(value)) return false;
	const url = new URL(value);
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
}

export const TestSigninStart = z.object({
	location: z.string().url().refine(isSafeProviderUrl, "must be an https URL"),
});

/** Start a test sign-in; the caller sends the browser to the returned address, and it comes back to the Sign-in tab. */
export function useStartTestSignin() {
	return useMutation({
		mutationFn: () =>
			request(TestSigninStart, "/admin/signin/test", { method: "POST" }),
	});
}

/** A waiting or running job is polled every two seconds, as the certificate page does. */
const ACTIVE_POLL_MS = 2000;
/** An open trial is polled more slowly, to see it kept, rolled back or expired. */
const TRIAL_POLL_MS = 15_000;

/** The provider in force, the current job and the newest test sign-in. */
export function useAdminSignin(enabled = true) {
	return useQuery({
		queryKey: signinKey,
		enabled,
		queryFn: () => request(AdminSignin, "/admin/signin"),
		refetchInterval: (query) => {
			const job = query.state.data?.job;
			if (isJobActive(job, SITE_JOB_STALE_MS)) return ACTIVE_POLL_MS;
			return job?.state === "trial" ? TRIAL_POLL_MS : false;
		},
		retry: false,
	});
}

/** The body may hold the client secret: gcTime 0 and the caller's reset drop it once sent. */
export function useApplySignin() {
	const client = useQueryClient();
	return useMutation({
		gcTime: 0,
		mutationFn: (body: SigninSettings) => sendJson(SiteJobView, "/admin/signin", body),
		onSuccess: () => client.invalidateQueries({ queryKey: signinKey }),
	});
}

const adminCoursesKey = ["admin", "courses"] as const;

/** Every course on the site with its profile (SPEC.md section 8.7). */
export function useAdminCourses() {
	return useQuery({
		queryKey: adminCoursesKey,
		queryFn: () => request(AdminCoursesResponse, "/admin/courses"),
	});
}

/** Sets any course's profile; the cached list takes the saved value. */
export function useSetAdminCourseProfile() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({ courseId, profile }: { courseId: string; profile: CourseProfile }) =>
			sendJson(
				CourseProfileResponse,
				`/admin/courses/${courseId}/profile`,
				{ profile },
				"PUT",
			),
		onSuccess: (saved) => {
			client.setQueryData<AdminCoursesResponse>(adminCoursesKey, (old) =>
				old?.map((course) =>
					course.id === saved.id ? { ...course, profile: saved.profile } : course,
				),
			);
			// An instructor's own list shows the profile too.
			void client.invalidateQueries({ queryKey: ["courses"], exact: true });
		},
	});
}

/** Closes or reopens any course (SPEC.md section 5.2); the cached lists take the new state. */
export function useSetAdminCourseClosed() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({ courseId, close }: { courseId: string; close: boolean }) =>
			request(
				CourseCloseResponse,
				`/admin/courses/${courseId}/${close ? "close" : "reopen"}`,
				{ method: "POST" },
			),
		onSuccess: (saved) => {
			client.setQueryData<AdminCoursesResponse>(adminCoursesKey, (old) =>
				old?.map((course) =>
					course.id === saved.id ? { ...course, closedAt: saved.closedAt } : course,
				),
			);
			// An instructor's own list and Course page show it too.
			void client.invalidateQueries({ queryKey: ["courses"] });
		},
	});
}

const removalsKey = (courseId: string) =>
	["admin", "courses", courseId, "removals"] as const;

/** The students removed from one course, newest first; read only while shown. */
export function useAdminCourseRemovals(courseId: string, enabled: boolean) {
	return useQuery({
		queryKey: removalsKey(courseId),
		enabled,
		queryFn: () =>
			request(CourseRemovalsResponse, `/admin/courses/${courseId}/removals`),
	});
}

/** Lifts one removal; the student leaves the cached list. */
export function useAdminLiftRemoval(courseId: string) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (userId: string) =>
			request(z.unknown(), `/admin/courses/${courseId}/members/${userId}/lift`, {
				method: "POST",
			}),
		onSuccess: (_body, userId) => {
			client.setQueryData<CourseRemovalsResponse>(removalsKey(courseId), (old) =>
				old?.filter((removal) => removal.userId !== userId),
			);
			void client.invalidateQueries({ queryKey: ["courses", courseId, "members"] });
		},
	});
}

/** Keep or roll back the open trial. */
export function useEndTrial() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: ({
			action,
			trialId,
			samePeople,
		}: {
			action: "keep" | "rollback";
			trialId: string;
			/** Keep only: carry every account on the provider over to the new issuer. */
			samePeople?: boolean;
		}) =>
			sendJson(
				SiteJobView,
				`/admin/signin/${action}`,
				samePeople ? { trialId, samePeople } : { trialId },
			),
		onSuccess: () => client.invalidateQueries({ queryKey: signinKey }),
	});
}

/** Carry every LDAP account over to the directory setup will be given next (SPEC.md section 24.13). */
export function useLdapCarryOver() {
	return useMutation({
		mutationFn: (body: LdapCarryOver) =>
			sendJson(LdapCarryOverResponse, "/admin/signin/ldap-carry-over", body),
	});
}
