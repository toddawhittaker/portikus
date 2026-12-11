import { z } from "zod";

/**
 * How a preview is shown to the student: inside the Portikus page, or as a
 * top-level browser tab (BROWSER-HANDLING.md §9.1).
 */
export const PreviewPresentation = z.enum(["embedded", "top-level"]);
export type PreviewPresentation = z.infer<typeof PreviewPresentation>;

/**
 * Request body for `POST /workspaces/{id}/preview-grants`
 * (BROWSER-HANDLING.md §9.1). The port range allowed by policy is narrower
 * than this; the route checks it against the configured range.
 */
export const PreviewGrantRequest = z.object({
	port: z.number().int().min(1).max(65535),
	presentation: PreviewPresentation,
});
export type PreviewGrantRequest = z.infer<typeof PreviewGrantRequest>;

/**
 * Response body for `POST /workspaces/{id}/preview-grants`
 * (BROWSER-HANDLING.md §9.1).
 */
export const PreviewGrantResponse = z.object({
	previewOrigin: z.string().url(),
	bootstrapUrl: z.string().url(),
	expiresAt: z.string().datetime(),
});
export type PreviewGrantResponse = z.infer<typeof PreviewGrantResponse>;

/**
 * Response body for `GET /workspaces/{id}/preview/embeddable`
 * (BROWSER-HANDLING.md §12). The control plane asks the student's
 * application once whether it allows being framed, because a parent page
 * cannot see that answer for itself: the browser fires the frame's load
 * event even for a navigation it refused.
 */
export const PreviewEmbeddableResponse = z.object({
	embeddable: z.boolean(),
	reason: z
		.enum(["x-frame-options", "frame-ancestors", "unreachable", "host-refused"])
		.optional(),
	/**
	 * With `host-refused`, the preview host the development server turned
	 * away and which server did it, so the tab can show the exact setting to
	 * add.
	 */
	refusedHost: z.string().optional(),
	refusedServer: z.enum(["vite", "webpack-dev-server", "django", "rails"]).optional(),
});
export type PreviewEmbeddableResponse = z.infer<typeof PreviewEmbeddableResponse>;

/** The bootstrap path on a preview origin (BROWSER-HANDLING.md §9.1). */
export const BOOTSTRAP_PATH = "/__portikus/bootstrap";

/** The wrapper page an embedded preview frames (BROWSER-HANDLING.md §12.1). */
export const WRAPPER_PATH = "/__portikus/frame/";

/**
 * The student Help topic on testing an API from a preview, which a preview
 * request with no preview cookie points to (SPEC.md §14.6).
 */
export const PREVIEW_API_HELP_TOPIC = "student-preview-api";

/** The clearing page a helper's tab stops at, on the clearing host (BROWSER-HANDLING.md §7.4). */
export const CLEAR_COOKIES_PATH = "/__portikus/clear-cookies";

/**
 * The first label of the clearing host. It has no `-<port>`, so it can never
 * parse as a preview host, and no student content is ever served there.
 */
export const CLEARING_HOST_LABEL = "clear";

/** The clearing host under a preview suffix (SPEC.md §24.3, BROWSER-HANDLING.md §7.4). */
export function clearingHost(suffix: string): string {
	return `${CLEARING_HOST_LABEL}.${suffix}`.toLowerCase();
}

/** Longest a single DNS label may be. */
const MAX_LABEL_LENGTH = 63;

/** Longest a full DNS name may be. */
const MAX_HOST_LENGTH = 253;

/** A workspace label as it may appear in a preview host. */
const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

/** A port with no sign, no leading zero, and no alternate numeric form. */
const PORT_PATTERN = /^[1-9][0-9]{0,4}$/;

/** The only characters a host name may hold, checked before any lowercasing. */
const ASCII_HOST = /^[A-Za-z0-9.-]+$/;

/**
 * Build the preview host for a workspace and port
 * (BROWSER-HANDLING.md §8): `<label>-<port>.<suffix>`.
 */
export function previewHost(label: string, port: number, suffix: string): string {
	return `${label}-${port}.${suffix}`;
}

/**
 * Parse a preview host back into its workspace label and port, or return
 * null (BROWSER-HANDLING.md §8).
 *
 * Deliberately strict: it accepts only ASCII, one label in front of the
 * suffix, and a plain decimal port. It rejects the application host, extra
 * labels, a trailing dot, Unicode, signs, leading zeros, and overflow. There
 * is no IDNA conversion: an `xn--` label is matched as the text it is. A
 * valid host is a routing name only and never evidence that the requester
 * may reach the workspace.
 *
 * The caller must strip any `:port` from an HTTP `Host` header first; a host
 * containing a colon is rejected.
 */
export function parsePreviewHost(
	host: string,
	suffix: string,
): { label: string; port: number } | null {
	if (typeof host !== "string" || typeof suffix !== "string") return null;
	if (host.length === 0 || host.length > MAX_HOST_LENGTH) return null;
	if (suffix.length === 0) return null;
	// Checked before lowercasing, which would turn a Kelvin sign into "k".
	if (!ASCII_HOST.test(host) || !ASCII_HOST.test(suffix)) return null;
	if (host.endsWith(".")) return null;

	// Host names are case-insensitive, but nothing else is normalized: a
	// port or a userinfo part means the caller gave us something we were not
	// meant to route.
	const normalized = host.toLowerCase();
	const normalizedSuffix = suffix.toLowerCase();

	const tail = `.${normalizedSuffix}`;
	if (!normalized.endsWith(tail)) return null;

	const first = normalized.slice(0, normalized.length - tail.length);
	if (first.length === 0 || first.length > MAX_LABEL_LENGTH) return null;
	// One label only: a dot here would mean an extra level under the suffix.
	if (first.includes(".")) return null;

	const hyphen = first.lastIndexOf("-");
	if (hyphen <= 0 || hyphen === first.length - 1) return null;

	const label = first.slice(0, hyphen);
	const portText = first.slice(hyphen + 1);

	if (!LABEL_PATTERN.test(label)) return null;
	if (!PORT_PATTERN.test(portText)) return null;

	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

	return { label, port };
}

/** The last two dot-separated labels of a name, or all of it when it has fewer. */
function lastTwoLabels(name: string): string {
	return name.split(".").slice(-2).join(".");
}

/** Whether a host is an IP address, which a browser treats as a site of its own. */
function isIpAddress(host: string): boolean {
	return host.includes(":") || /^[0-9.]+$/.test(host);
}

/**
 * Whether browsers keep the preview hosts on a different site from the
 * Portikus host, so clearing every cookie of the preview domain cannot sign
 * anyone out of Portikus (SPEC.md §24.3, BROWSER-HANDLING.md §7.4). They are
 * one site when the names are equal, the suffix sits under the host, or the
 * two share their last two labels; an IP address is its own site. Two labels
 * err toward "one site" for suffixes such as ac.uk, which only means no
 * clearing. `portikus setup` warns by the same rule.
 */
export function previewSiteIsSeparate(
	publicHost: string,
	previewSuffix: string,
): boolean {
	const host = publicHost.toLowerCase();
	const suffix = previewSuffix.toLowerCase();
	if (host === suffix) return false;
	if (isIpAddress(host) || isIpAddress(suffix)) return true;
	if (lastTwoLabels(host) === lastTwoLabels(suffix)) return false;
	return !suffix.endsWith(`.${host}`);
}
