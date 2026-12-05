/**
 * What is listening in the student's workspace, and opening one of those
 * services as a preview in a new tab, for the session's helper (ADR 0063).
 * The listing is the student's Running list with less in it: the API drops
 * every process and container detail, so a service is named by its port.
 */
import {
	ListeningService,
	type PreviewGrantRequest,
	PreviewGrantResponse,
} from "@portikus/contracts";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { request, sendJson } from "../../api/request.js";
import { checkedGrant } from "../../preview/grants.js";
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

/** Where this browser remembers whose workspace it last opened a live-help preview of. */
export const LAST_HELPED_KEY = "portikus.liveHelp.lastPreviewWorkspace";

/**
 * The workspace a preview origin belongs to: its first label is
 * `<workspace label>-<port>` (BROWSER-HANDLING.md §8), so every port of one
 * workspace gives the same answer.
 */
function workspaceOf(previewOrigin: string): string {
	const first = new URL(previewOrigin).hostname.split(".")[0] ?? "";
	return first.replace(/-[0-9]+$/, "");
}

/**
 * The address the helper's tab opens. Previews under one domain are one site
 * to the browser, so before a different student's preview, or when this
 * browser cannot say whose it opened last, the tab first stops at the
 * destination host's clear-cookies page, which clears what the last student's
 * application planted and then continues to the bootstrap (SPEC.md §24.3,
 * BROWSER-HANDLING.md §7.4). A student's own previews never come here.
 */
function helperPreviewUrl(grant: PreviewGrantResponse): string {
	const workspace = workspaceOf(grant.previewOrigin);
	let last: string | null = null;
	try {
		last = localStorage.getItem(LAST_HELPED_KEY);
		localStorage.setItem(LAST_HELPED_KEY, workspace);
	} catch {
		// A blocked store remembers nothing, so every open is a switch.
	}
	if (last === workspace) return grant.bootstrapUrl;
	const url = new URL(grant.bootstrapUrl);
	url.pathname = "/__portikus/clear-cookies";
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
