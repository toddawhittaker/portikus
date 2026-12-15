/**
 * Asking the control plane for a preview grant (BROWSER-HANDLING.md §9.1).
 *
 * The browser never builds a preview URL itself: the API works out the
 * preview host, mints a single-use bootstrap ticket, and hands back both.
 * Everything a Preview tab loads comes from one of those two values.
 */
import {
	BOOTSTRAP_PATH,
	PreviewEmbeddableResponse,
	PreviewGrantResponse,
	WRAPPER_PATH,
} from "@portikus/contracts";
import { z } from "zod";
import { request, sendJson } from "../api/request.js";

export type Grant = PreviewGrantResponse;

/** Said when the API hands back a preview address that fails `checkedGrant`. */
export const UNTRUSTED_PREVIEW_TEXT =
	"Portikus was sent a preview address it does not trust, so it did not open it.";

/** A grant whose addresses fail `checkedGrant`. */
export class UntrustedPreviewError extends Error {
	constructor() {
		super(UNTRUSTED_PREVIEW_TEXT);
	}
}

/**
 * A grant whose addresses are where a grant may send the browser, or an
 * error (SPEC.md §24.3). The preview origin is a bare https origin on another
 * host than this page, and the bootstrap URL is that origin's bootstrap path
 * with only the ticket. The API is trusted to have chosen the right preview
 * host; this stops a malformed answer from framing, opening, or resetting
 * anything else.
 */
export function checkedGrant<T extends Grant>(grant: T): T {
	let origin: URL;
	let bootstrap: URL;
	try {
		origin = new URL(grant.previewOrigin);
		bootstrap = new URL(grant.bootstrapUrl);
	} catch {
		throw new UntrustedPreviewError();
	}
	const trusted =
		origin.protocol === "https:" &&
		origin.origin === grant.previewOrigin &&
		origin.hostname !== window.location.hostname &&
		bootstrap.origin === origin.origin &&
		bootstrap.username === "" &&
		bootstrap.password === "" &&
		bootstrap.pathname === BOOTSTRAP_PATH &&
		bootstrap.hash === "" &&
		[...bootstrap.searchParams.keys()].join() === "t" &&
		bootstrap.searchParams.get("t") !== "";
	if (!trusted) throw new UntrustedPreviewError();
	return grant;
}

/** Where this browser remembers whose workspace it last opened a preview of. */
export const LAST_PREVIEWED_KEY = "portikus.liveHelp.lastPreviewWorkspace";

/**
 * The workspace a preview origin belongs to: its first label is
 * `<workspace label>-<port>` (BROWSER-HANDLING.md §8), so every port of one
 * workspace gives the same answer.
 */
function workspaceOf(previewOrigin: string): string {
	const first = new URL(previewOrigin).hostname.split(".")[0] ?? "";
	return first.replace(/-[0-9]+$/, "");
}

/** Marks a workspace whose clearing stop was made but not yet confirmed. */
const PENDING = "pending:";

/**
 * Whether a helper's tab must stop at the clearing host before this origin:
 * the last confirmed preview was another workspace's, or this browser cannot
 * say (SPEC.md §24.3, BROWSER-HANDLING.md §7.4).
 */
export function needsClearing(previewOrigin: string): boolean {
	try {
		return localStorage.getItem(LAST_PREVIEWED_KEY) !== workspaceOf(previewOrigin);
	} catch {
		// A blocked store remembers nothing, so every open is a switch.
		return true;
	}
}

/**
 * Note that a tab was sent to the clearing host for this origin's workspace.
 * This page cannot see whether the tab got there (pop-up closed, host
 * unreachable), so the first stop only leaves a pending mark, which still
 * counts as a switch; the workspace is recorded by the next stop for the
 * same workspace, so one lost stop is repeated rather than trusted.
 */
export function recordClearingStop(previewOrigin: string): void {
	const workspace = workspaceOf(previewOrigin);
	try {
		const confirmed =
			localStorage.getItem(LAST_PREVIEWED_KEY) === `${PENDING}${workspace}`;
		localStorage.setItem(
			LAST_PREVIEWED_KEY,
			confirmed ? workspace : `${PENDING}${workspace}`,
		);
	} catch {
		// A blocked store remembers nothing, so every open is a switch.
	}
}

/** Remember that this browser opened a preview of this origin's workspace directly. */
function recordPreview(previewOrigin: string): void {
	try {
		localStorage.setItem(LAST_PREVIEWED_KEY, workspaceOf(previewOrigin));
	} catch {
		// A blocked store remembers nothing, so every open is a switch.
	}
}

/**
 * Ask for a grant on the signed-in user's own workspace. It is remembered as
 * the last workspace this browser previewed, so a helper's next live-help
 * preview counts as a switch and clears what this one's application planted
 * (BROWSER-HANDLING.md §7.4). A student's own opens never read it.
 */
export async function requestGrant(
	workspaceId: string,
	port: number,
	presentation: "embedded" | "top-level",
): Promise<Grant> {
	const grant = checkedGrant(
		await sendJson(PreviewGrantResponse, `/workspaces/${workspaceId}/preview-grants`, {
			port,
			presentation,
		}),
	);
	recordPreview(grant.previewOrigin);
	return grant;
}

/** A random code for one embedded bootstrap and its frame address. */
function frameCode(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/**
 * Spend an embedded grant from this page and return the ticket-free address
 * the frame opens (BROWSER-HANDLING.md §9.1, §16.4).
 *
 * The ticket never goes into the frame: a service worker the preview's
 * application registered answers navigations of pages it controls, the
 * frame's included, but not a request from this document. So this page
 * fetches the bootstrap itself, the browser keeps the cookie it sets, and the
 * frame then opens the wrapper page. The response is opaque (`no-cors`);
 * only its `Set-Cookie` matters, and the browser applies that itself.
 *
 * The same random code goes on the bootstrap and on the frame address, so
 * that frame alone is told when the browser refused the cookie
 * (BROWSER-HANDLING.md §7.2).
 */
export async function bootstrapEmbedded(grant: Grant): Promise<string> {
	const code = frameCode();
	const bootstrap = new URL(grant.bootstrapUrl);
	bootstrap.searchParams.set("b", code);
	await fetch(bootstrap.href, {
		mode: "no-cors",
		credentials: "include",
		cache: "no-store",
	});
	return `${grant.previewOrigin}${WRAPPER_PATH}?b=${code}`;
}

/**
 * Ask the control plane whether the application on this port allows being
 * framed (BROWSER-HANDLING.md §12).
 *
 * The page cannot work this out itself: Chromium fires the frame's `load`
 * event even for a navigation it refused, and a parent may not read the
 * frame's response headers. So the API asks the application once and reports
 * only the verdict.
 */
export async function probeEmbeddable(
	workspaceId: string,
	port: number,
): Promise<PreviewEmbeddableResponse> {
	return request(
		PreviewEmbeddableResponse,
		`/workspaces/${workspaceId}/preview/embeddable?port=${port}`,
	);
}

/**
 * Open a preview in a new browser tab.
 *
 * The blank tab is opened from inside the click, because a browser blocks a
 * window opened after an await. It is then pointed at the bootstrap URL, so
 * one click leaves exactly one tab. Returns false when the grant failed and
 * the caller should say so.
 */
export async function openPreviewInNewTab(
	workspaceId: string,
	port: number,
): Promise<boolean> {
	const opened = window.open("about:blank", "_blank");
	if (opened) opened.opener = null;
	try {
		const grant = await requestGrant(workspaceId, port, "top-level");
		if (opened) opened.location.replace(grant.bootstrapUrl);
		else window.open(grant.bootstrapUrl, "_blank", "noopener,noreferrer");
		return true;
	} catch {
		opened?.close();
		return false;
	}
}

/** Revoke this workspace's preview sessions (BROWSER-HANDLING.md §9.2). */
export async function resetPreviewData(workspaceId: string): Promise<void> {
	await request(z.unknown(), `/workspaces/${workspaceId}/preview/reset`, {
		method: "POST",
	});
}

/**
 * Ask the preview origin to clear the browser data it holds
 * (BROWSER-HANDLING.md §16.4).
 *
 * This runs from the Portikus page, not from inside the preview frame. An
 * application may register a service worker whose scope covers the whole
 * preview origin, and such a worker answers navigations made by pages it
 * controls — so navigating the frame to a reserved path could be answered
 * by the application instead of by the edge. This document is not a client
 * of that worker, so the request goes to the network, reaches the edge, and
 * comes back with a `Clear-Site-Data` header that drops the origin's storage
 * and service worker registrations, together with a `Set-Cookie` expiring
 * every cookie the request carried. The cookies travel because the fetch
 * sends credentials; `Clear-Site-Data: "cookies"` cannot be used, because a
 * browser applies it to the whole registrable domain and would sign the
 * student out of Portikus (BROWSER-HANDLING.md §16.4).
 *
 * The response is opaque (`no-cors`), which is fine: nothing is read from
 * it. Only its headers matter, and the browser applies those itself.
 */
export async function clearPreviewOriginData(previewOrigin: string): Promise<void> {
	await fetch(`${previewOrigin}/__portikus/reset`, {
		mode: "no-cors",
		credentials: "include",
		cache: "no-store",
	});
}
