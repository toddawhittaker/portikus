/**
 * Asking a student's application whether it allows being framed
 * (BROWSER-HANDLING.md §12).
 *
 * A student application may send `X-Frame-Options` or a CSP
 * `frame-ancestors` directive that refuses framing. Portikus must preserve
 * that policy and offer "Open in new tab" instead — but the Portikus page
 * cannot tell that the refusal happened: Chromium fires the iframe's `load`
 * event for a navigation it refused, and the parent may not read the frame's
 * response headers. So the control plane asks once, on the student's behalf.
 *
 * This is the one place where the API speaks HTTP to a student application.
 * Two rules keep it safe:
 *
 *  - The address comes from the listening registry and the workspace row,
 *    exactly as `/preview/authorize` takes it, and never from anything the
 *    request carries. A caller chooses a workspace and a port, not a host, so
 *    there is no server-side request forgery to be had: the only reachable
 *    targets are ports the caller's own workspace is already listening on and
 *    that preview policy allows.
 *  - Nothing from the answer but the two framing headers is looked at or
 *    returned, with one narrow exception: when the application answers the
 *    way a development server refuses an unknown `Host`, the first few
 *    kilobytes are matched against that server's fixed refusal page.
 *    Only which of those sentences matched leaves this file; no application
 *    content is returned, stored, or logged.
 *
 * A listener the agent found speaking TLS is asked over HTTPS with
 * certificate checks off, because a development server's certificate is
 * self-signed; the target is still only the registry's (ADR 0041).
 */

import {
	request as httpRequest,
	type IncomingHttpHeaders,
	type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { PreviewEmbeddableResponse } from "@portikus/contracts";

/** How long the application has to answer before it counts as unreachable. */
const PROBE_TIMEOUT_MS = 3_000;

/**
 * How much of a refused answer is read while looking for a development
 * server's "this host is not allowed" message. Nothing read
 * here is returned or logged; only the match is.
 */
export const MAX_REFUSAL_BODY_BYTES = 4_096;

type EmbeddableReason =
	| "x-frame-options"
	| "frame-ancestors"
	| "unreachable"
	| "host-refused";

/** How the application on the port speaks, from the agent's TLS probe. */
export type UpstreamScheme = "http" | "https";

/** Only the agent's TLS probe makes an upstream HTTPS; anything else is HTTP. */
export function upstreamScheme(protocolHint: string): UpstreamScheme {
	return protocolHint === "https" ? "https" : "http";
}

/** A development server whose refusal of the preview host is recognised. */
export type RefusingServer = NonNullable<PreviewEmbeddableResponse["refusedServer"]>;

export interface EmbeddableVerdict {
	embeddable: boolean;
	reason?: EmbeddableReason;
	/** The preview host the development server refused. */
	refusedHost?: string;
	/** Which server refused it, so the tab can show the right setting. */
	refusedServer?: RefusingServer;
}

/** webpack-dev-server 4's whole answer to a host it does not allow. */
const WDS4_REFUSAL = "Invalid Host header";

/**
 * The refusals this code recognises, each with the status its server sends
 * (BROWSER-HANDLING.md §14 lists which frameworks need a line at all).
 *
 * Next.js 16 and Jupyter are not here: Next.js serves the page and refuses
 * only its `/_next` requests that carry an `Origin`, and Jupyter answers `/`
 * with a redirect, so a probe of `/` sees neither refusal.
 */
const HOST_REFUSALS: { server: RefusingServer; status: number; pattern: RegExp }[] = [
	// The exact sentence only. A bare mention of `server.allowedHosts` is not
	// a refusal: a student's own page, a tutorial or an error trace may carry
	// those words and must not be read as one.
	{
		server: "vite",
		status: 403,
		pattern: /blocked request\.[\s\S]{0,200}?is not allowed/i,
	},
	// Versions 5 and later.
	{
		server: "webpack-dev-server",
		status: 403,
		pattern: /invalid host(\/origin)? header/i,
	},
	// Version 4 answers 200, so only a body that is the sentence and nothing
	// else counts.
	{
		server: "webpack-dev-server",
		status: 200,
		pattern: /^\s*invalid host header\s*$/i,
	},
	// Django's DEBUG page names the exception in its title, inside the first
	// kilobyte; the sentence naming the host comes later than the cap.
	{ server: "django", status: 400, pattern: /<title>DisallowedHost\s+at\s/ },
	// Rails' blocked-host page names the hosts past the cap too. In development
	// this title with a 403 is only ever host authorization.
	{
		server: "rails",
		status: 403,
		pattern: /<title>Action Controller: Exception caught<\/title>/,
	},
];

/** Whether an answer with this status could be one of the refusals above. */
function mayBeRefusal(status: number): boolean {
	return HOST_REFUSALS.some((refusal) => refusal.status === status);
}

/**
 * Which development server refused the preview host, if the answer says so.
 *
 * The status must be the one that server refuses with: a page that merely
 * mentions the words is not a refusal.
 */
export function hostRefusalFrom(status: number, body: string): RefusingServer | null {
	for (const refusal of HOST_REFUSALS) {
		if (refusal.status === status && refusal.pattern.test(body)) return refusal.server;
	}
	return null;
}

/**
 * Decide from an application's headers whether it may be framed by the
 * Portikus page at `portikusOrigin`.
 *
 * `SAMEORIGIN` counts as a refusal: the preview runs on its own host, so the
 * Portikus page is never the application's own origin.
 */
export function verdictFromHeaders(
	headers: Headers,
	portikusOrigin: string,
): EmbeddableVerdict {
	// Several X-Frame-Options headers arrive joined with commas. Any part
	// that refuses framing refuses it for the whole answer.
	const xfo = headers.get("x-frame-options");
	if (xfo) {
		for (const part of xfo.split(",")) {
			const value = part.trim().toLowerCase();
			if (value === "deny" || value === "sameorigin") {
				return { embeddable: false, reason: "x-frame-options" };
			}
		}
	}

	for (const sources of frameAncestors(headers.get("content-security-policy"))) {
		if (!ancestorsAllow(sources, portikusOrigin)) {
			return { embeddable: false, reason: "frame-ancestors" };
		}
	}

	return { embeddable: true };
}

/**
 * Every `frame-ancestors` source list a CSP header carries.
 *
 * One header line may hold several policies separated by semicolons, and
 * several headers arrive joined with commas. A CSP source list never contains
 * a comma, so splitting on both characters gives one directive per piece.
 * Every policy applies at once, so every list found must allow us.
 */
function frameAncestors(header: string | null): string[][] {
	if (!header) return [];
	const found: string[][] = [];
	for (const directive of header.split(/[;,]/)) {
		const parts = directive.trim().split(/\s+/).filter(Boolean);
		if (parts[0]?.toLowerCase() !== "frame-ancestors") continue;
		found.push(parts.slice(1).map((source) => source.toLowerCase()));
	}
	return found;
}

/** Whether a `frame-ancestors` source list lets `portikusOrigin` frame us. */
function ancestorsAllow(sources: string[], portikusOrigin: string): boolean {
	if (sources.length === 0) return false;
	const wanted = new URL(portikusOrigin);
	for (const source of sources) {
		if (source === "'none'") return false;
		if (source === "*") return true;
		// Only exact origins are honoured. Scheme and wildcard-host sources are
		// treated as a refusal, which shows the student the overlay and the
		// "Open in new tab" button rather than a blank frame.
		if (!source.includes("://")) continue;
		try {
			const allowed = new URL(source);
			if (allowed.protocol === wanted.protocol && allowed.host === wanted.host) {
				return true;
			}
		} catch {
			// An unparseable source allows nothing.
		}
	}
	return false;
}

/** One answer from the application: its status, headers, and start of body. */
interface ProbeAnswer {
	status: number;
	headers: Headers;
	/** At most MAX_REFUSAL_BODY_BYTES, and only when the caller asked. */
	body: string;
}

function toHeaders(raw: IncomingHttpHeaders): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(raw)) {
		if (typeof value === "string") headers.append(name, value);
		else if (Array.isArray(value)) for (const one of value) headers.append(name, one);
	}
	return headers;
}

/**
 * Ask the application once.
 *
 * `node:http` rather than `fetch`, because the request must present the
 * preview host: a development server that checks `Host` only refuses the
 * name the student's browser would use, and `fetch` ignores a `host` header.
 */
function ask(
	upstream: string,
	scheme: UpstreamScheme,
	method: "HEAD" | "GET",
	hostHeader: string,
	/** Read the start of the body only for answers this says yes to. */
	wantBody: (status: number, headers: Headers) => boolean,
	signal: AbortSignal,
): Promise<ProbeAnswer> {
	const separator = upstream.lastIndexOf(":");
	const hostname = upstream.slice(0, separator);
	const port = Number(upstream.slice(separator + 1));
	return new Promise((resolve, reject) => {
		// The answer settles once, whether that is the end of the body, the
		// cap being reached, or a socket error.
		let settled = false;
		const settle = (answer: ProbeAnswer) => {
			if (settled) return;
			settled = true;
			resolve(answer);
		};
		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			reject(error);
		};
		const options = {
			host: hostname,
			port,
			path: "/",
			method,
			signal,
			headers: { host: hostHeader },
		};
		const onResponse = (response: IncomingMessage) => {
			const headers = toHeaders(response.headers);
			const status = response.statusCode ?? 0;
			let body = "";
			if (!wantBody(status, headers)) {
				response.resume();
				settle({ status, headers, body });
				return;
			}
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				if (settled) return;
				body += chunk.slice(0, MAX_REFUSAL_BODY_BYTES - body.length);
				if (body.length < MAX_REFUSAL_BODY_BYTES) return;
				// Enough to recognise a refusal. The rest of the student's
				// page never enters this process: the connection goes now.
				response.destroy();
				settle({ status, headers, body });
			});
			response.on("end", () => settle({ status, headers, body }));
			response.on("error", fail);
		};
		// A student's development certificate is self-signed, so it is not
		// checked on this one hop to the workspace.
		const outbound =
			scheme === "https"
				? httpsRequest({ ...options, rejectUnauthorized: false }, onResponse)
				: httpRequest(options, onResponse);
		outbound.on("error", fail);
		outbound.end();
	});
}

/**
 * Whether a 200 answer is as long as webpack-dev-server 4's refusal. Only
 * then is a 200 body read at all, so a student's ordinary page never is.
 */
function looksLikeWds4Refusal(status: number, headers: Headers): boolean {
	return (
		status === 200 &&
		headers.get("content-length") === String(Buffer.byteLength(WDS4_REFUSAL))
	);
}

/**
 * Ask one application whether it allows framing. `upstream` is a
 * `host:port` the registry vouched for, and `previewHost` the public name
 * the student's browser would use. Both are required: a development server
 * that checks `Host` refuses only the public name, so falling back to the
 * upstream address would quietly stop recognising the refusal.
 *
 * `HEAD /` first, because it costs the application least. An application
 * that refuses HEAD gets one `GET /`, and so does one whose HEAD answer is
 * exactly as long as webpack-dev-server 4's 200 refusal. The body of that
 * answer is read only when its status is one a refusal uses, only up to
 * MAX_REFUSAL_BODY_BYTES, and only to see whether a development server is
 * refusing the preview host.
 * No part of it is returned, stored, or logged.
 */
export async function probeEmbeddable(
	upstream: string,
	scheme: UpstreamScheme,
	portikusOrigin: string,
	previewHost: string,
): Promise<EmbeddableVerdict> {
	const hostHeader = previewHost;
	// One budget for both attempts, so a slow application cannot hold the
	// route for twice the timeout.
	const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	try {
		let answer = await ask(upstream, scheme, "HEAD", hostHeader, () => false, signal);
		if (answer.status >= 400 || looksLikeWds4Refusal(answer.status, answer.headers)) {
			// An application that will not answer HEAD gets one GET instead.
			answer = await ask(
				upstream,
				scheme,
				"GET",
				hostHeader,
				(status, headers) =>
					status === 200 ? looksLikeWds4Refusal(status, headers) : mayBeRefusal(status),
				signal,
			);
		}
		const server = hostRefusalFrom(answer.status, answer.body);
		if (server) {
			return {
				embeddable: false,
				reason: "host-refused",
				refusedHost: hostHeader,
				refusedServer: server,
			};
		}
		return verdictFromHeaders(answer.headers, portikusOrigin);
	} catch {
		return { embeddable: false, reason: "unreachable" };
	}
}
