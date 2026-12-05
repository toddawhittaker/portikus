/**
 * The edge's rules that need no browser, Playwright or database: what the
 * authorize subrequest carries, where an authorized request goes, and what a
 * bridge path is. `preview-gateway.ts` stands in for Caddy with them, and
 * `scripts/preview-edge.test.ts` pins them (BROWSER-HANDLING.md sections 10
 * and 14, Caddyfile.j2).
 */

/** The preview suffix the end-to-end API is configured with. */
export const PREVIEW_SUFFIX = ".preview.localhost";

// e2e cannot import @portikus/contracts; these are its CLEARING_HOST_LABEL
// under the suffix, CLEAR_COOKIES_PATH and BOOTSTRAP_PATH.
/** The reserved host a helper's tab clears preview cookies on (BROWSER-HANDLING.md §7.4). */
export const CLEARING_HOST = `clear${PREVIEW_SUFFIX}`;
export const CLEAR_COOKIES_PATH = "/__portikus/clear-cookies";
const BOOTSTRAP_PATH = "/__portikus/bootstrap";
const RESET_PATH = "/__portikus/reset";

/**
 * What the edge does with a request before any authorization, as the
 * Caddyfile's preview site does: on the clearing host only the clearing page
 * goes to the API and every other path is a 404; on a preview host the
 * bootstrap and reset go to the API and everything else is the preview's.
 */
export function edgeRoute(
	hostname: string,
	pathname: string,
): "api" | "not-found" | "preview" {
	if (hostname === CLEARING_HOST) {
		return pathname === CLEAR_COOKIES_PATH ? "api" : "not-found";
	}
	return pathname === BOOTSTRAP_PATH || pathname === RESET_PATH ? "api" : "preview";
}

/**
 * An `Origin` as the deployed edge would see it. The stand-in's browser talks
 * plain HTTP where Caddy terminates TLS, so a preview origin is spelled with
 * `https`, as `previewOriginFor` does; any other origin is left as it came.
 */
export function edgeOrigin(origin: string): string {
	try {
		const url = new URL(origin);
		if (url.protocol === "http:" && url.hostname.endsWith(PREVIEW_SUFFIX)) {
			return `https://${url.host}`;
		}
	} catch {
		// "null" and other opaque origins are passed on as they are.
	}
	return origin;
}

/**
 * The headers of the authorize subrequest (what Caddy tells the API).
 * Nothing a client sent is copied but its cookie and `Origin`, so a client's
 * own `X-Portikus-*` headers can never reach the API. `upgrade` is the
 * request's `Upgrade` value, `null` for a plain request.
 */
export function authorizeHeaders(request: {
	host: string;
	uri: string;
	cookie: string;
	origin: string | null;
	upgrade: string | null;
}): Record<string, string> {
	return {
		"x-forwarded-host": request.host,
		"x-forwarded-proto": "https",
		"x-forwarded-uri": request.uri,
		cookie: request.cookie,
		...(request.origin === null ? {} : { origin: edgeOrigin(request.origin) }),
		...(request.upgrade === null ? {} : { "x-portikus-upgrade": request.upgrade }),
	};
}

/**
 * Where an authorized request goes (what the API tells Caddy). The answer
 * must name its viewer: an owner goes to the upstream, a helper to the relay
 * the answer names, and a helper with no relay, an unknown viewer, or none at
 * all fails closed with 502. The scheme is the one the upstream speaks.
 */
export function authorizedTarget(
	answer: Headers,
): { address: string; scheme: "http" | "https" } | { status: 502 } {
	const viewer = answer.get("x-portikus-viewer");
	if (viewer !== "owner" && viewer !== "helper") return { status: 502 };
	const scheme =
		answer.get("x-portikus-upstream-scheme") === "https" ? "https" : "http";
	if (viewer === "helper") {
		const relay = answer.get("x-portikus-relay");
		return relay ? { address: relay, scheme } : { status: 502 };
	}
	const upstream = answer.get("x-portikus-upstream");
	if (!upstream) throw new Error("the authorization answer named no upstream");
	return { address: upstream, scheme };
}

/** Where the same-origin bridge to another workspace port starts. */
export const BRIDGE_PREFIX = "/__portikus/ports/";

/**
 * The bridge path of BROWSER-HANDLING.md section 14: a port with no leading
 * zero, then a slash, then the rest, which is captured.
 */
const BRIDGE_PATH = /^\/__portikus\/ports\/[1-9][0-9]*\/(.*)$/s;

/**
 * The path the application is asked for when a bridge path has its prefix
 * stripped, as Caddy's `uri path_regexp` does, or null for any other path
 * under the prefix, which Caddy answers with 404.
 */
export function bridgedPath(pathname: string): string | null {
	const rest = BRIDGE_PATH.exec(pathname)?.[1];
	return rest === undefined ? null : `/${rest}`;
}
