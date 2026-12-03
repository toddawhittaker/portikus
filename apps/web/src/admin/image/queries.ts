import {
	AdminImage,
	ImageDiff,
	ImageJobDetail,
	type ImageJobRequest,
	ImageJobView,
} from "@portikus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { request, sendJson } from "../../api/request.js";
import { isActive, JOB_POLL_MS, useJobDetail } from "../JobPanel.js";

const imageKey = ["admin", "image"] as const;

/** The images, their roles and the current job; polled while a job is active. */
export function useAdminImage() {
	return useQuery({
		queryKey: imageKey,
		queryFn: () => request(AdminImage, "/admin/image"),
		refetchInterval: (query) =>
			isActive(query.state.data?.job?.state) ? JOB_POLL_MS : false,
		retry: false,
	});
}

/** One job's status and the tail of its log; `pageState` decides the polling until the first answer. */
export function useImageJob(id: string | null, pageState: ImageJobView["state"]) {
	return useJobDetail({
		queryKey: [...imageKey, "job", id],
		queryFn: () =>
			request(ImageJobDetail, `/admin/image/jobs/${encodeURIComponent(id ?? "")}`),
		stateOf: (data) => data.job.state,
		pageState,
		enabled: id !== null,
	});
}

/** What `to` changes against `from`; null skips the request. */
export function useImageDiff(from: string | null, to: string | null) {
	return useQuery({
		queryKey: [...imageKey, "diff", from, to],
		queryFn: () =>
			request(
				ImageDiff,
				`/admin/image/diff?from=${encodeURIComponent(from ?? "")}&to=${encodeURIComponent(to ?? "")}`,
			),
		enabled: from !== null && to !== null,
	});
}

export function useRequestImageJob() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: (body: ImageJobRequest) =>
			sendJson(ImageJobView, "/admin/image/jobs", body),
		// Waiting for the refetch lets a confirm dialog return focus to the new job heading.
		// A refusal (say, a rollback with no previous version) means the page was stale, so reload then too.
		onSettled: () => client.invalidateQueries({ queryKey: imageKey }),
	});
}
