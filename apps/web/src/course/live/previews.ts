/**
 * What is listening in the student's workspace, and opening one of those
 * services as a preview in a new tab, for the session's helper (ADR 0063).
 * The listing is the student's Running list with less in it: the API drops
 * every process and container detail, so a service is named by its port.
 */
import {
	CLEAR_COOKIES_PATH,
	clearingHost,
	ListeningService,
	type PreviewGrantRequest,
	PreviewGrantResponse,
} from "@portikus/contracts";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { request, sendJson } from "../../api/request.js";
import { checkedGrant, recordPreview } from "../../preview/grants.js";
import { LIVE_POLL_MS, type LiveRef, liveBase } from "./queries.js";

/** One listener as the helper sees it. */
export const LiveListening = z.object({
	port: ListeningService.shape.port,
	previewReachability: ListeningService.shape.previewReachability.optional(),
	system: z.boolean().default(false),
});
export type LiveListening = z.infer<typeof LiveListening>;

/** Response body for `GET /courses/:courseId/live-help/:sid/listening`. */
const LiveListeningResponse = z.object({ services: z.array(LiveListening) });

/** The services worth offering: the student's own, that a preview can reach. */
export function previewable(services: readonly LiveListening[]): LiveListening[] {
	return services
		.filter((service) => !service.system && service.previewReachability !== "denied")
		.sort((a, b) => a.port - b.port);
}

export function useLiveListening(ref: LiveRef, enabled: boolean) {
	return useQuery({
		queryKey: ["courses", ref.courseId, "live-help", ref.sessionId, "listening"],
		queryFn: () => request(LiveListeningResponse, `${liveBase(ref)}/listening`),
		select: (body) => previewable(body.services),
		refetchInterval: LIVE_POLL_MS,
		enabled,
	});
}

/**
 * The address the helper's tab opens. Previews under one domain are one site
 * to the browser, so before a different workspace's preview, the helper's
 * own included, or when this browser cannot say whose it opened last, the
 * tab first stops at the clearing host, which clears what the last
 * application planted and then sends the tab on to the destination's
 * bootstrap (SPEC.md §24.3, BROWSER-HANDLING.md §7.4). No student content is
 * ever served on the clearing host, so no student service worker can answer
 * that stop. A student's own previews never come here.
 */
function helperPreviewUrl(grant: PreviewGrantResponse): string {
	if (!recordPreview(grant.previewOrigin)) return grant.bootstrapUrl;
	const origin = new URL(grant.previewOrigin);
	const suffix = origin.hostname.slice(origin.hostname.indexOf(".") + 1);
	const url = new URL(`https://${clearingHost(suffix)}`);
	url.port = origin.port;
	url.pathname = CLEAR_COOKIES_PATH;
	url.search = new URLSearchParams({
		h: origin.hostname,
		t: new URL(grant.bootstrapUrl).searchParams.get("t") ?? "",
	}).toString();
	return url.href;
}

/**
 * Open one port's preview in a new tab. The blank tab is opened inside the
 * click, because a browser blocks a window opened after an await, and its
 * opener is cut so the student's code cannot reach this page. Returns false
 * when the grant failed, or named an address a grant may not send the
 * browser to, and the caller should say so.
 */
export async function openLivePreview(ref: LiveRef, port: number): Promise<boolean> {
	const opened = window.open("about:blank", "_blank");
	if (opened) opened.opener = null;
	try {
		const body: PreviewGrantRequest = { port, presentation: "top-level" };
		const grant = checkedGrant(
			await sendJson(PreviewGrantResponse, `${liveBase(ref)}/preview-grants`, body),
		);
		const target = helperPreviewUrl(grant);
		if (opened) opened.location.replace(target);
		else window.open(target, "_blank", "noopener,noreferrer");
		return true;
	} catch {
		opened?.close();
		return false;
	}
}
