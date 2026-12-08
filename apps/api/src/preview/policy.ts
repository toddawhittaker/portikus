import type { ApiConfig } from "@portikus/config";
import {
	type PreviewGrantResponse,
	parsePreviewHost,
	previewHost,
} from "@portikus/contracts";

/**
 * How many preview requests one student may make in a minute, counting
 * bootstrap tickets and framing probes together. Both make the control plane
 * work on the student's behalf — a probe holds an outbound socket for up to
 * three seconds — so they share one budget. Opening a preview, reloading it
 * and switching ports are all well under this; a page asking in a loop is
 * not. Counted in this process, which the pilot runs one of (ADR 0010).
 */
export const PREVIEW_REQUESTS_PER_WINDOW = 30;
export const PREVIEW_WINDOW_MS = 60_000;

/**
 * Whether a port may ever be previewed (BROWSER-HANDLING.md §8, §23). The
 * configured range and deny list are the whole policy; a listening service on
 * a denied port is still refused.
 */
export function portAllowed(config: ApiConfig, port: number): boolean {
	if (!Number.isInteger(port)) return false;
	if (port < config.PREVIEW_PORT_MIN || port > config.PREVIEW_PORT_MAX) return false;
	return !config.previewDeniedPorts.includes(port);
}

/** The public port a preview URL carries; 443 is left off the host. */
function previewPublicPort(config: ApiConfig): number | null {
	let port: string;
	try {
		port = new URL(config.PUBLIC_URL).port;
	} catch {
		return null;
	}
	if (port === "") return null;
	const parsed = Number(port);
	return Number.isInteger(parsed) && parsed !== 443 ? parsed : null;
}

/** The origin of a preview host, with the public port when it is not 443. */
export function previewOriginFor(config: ApiConfig, host: string): string {
	const port = previewPublicPort(config);
	return `https://${host}${port === null ? "" : `:${port}`}`;
}

/**
 * Whether `origin` is exactly the origin of a preview host of the workspace
 * labelled `label`, on an allowed port: the origin a WebSocket upgrade must
 * carry (SPEC.md §24.3). Rebuilding the origin from its parsed parts and
 * comparing the whole string refuses any other case, scheme, port, suffix,
 * or a label that only starts or ends like this one.
 */
export function sameWorkspacePreviewOrigin(
	config: ApiConfig,
	origin: string | undefined,
	label: string,
): boolean {
	if (!origin) return false;
	const match = /^https:\/\/([A-Za-z0-9.-]+)(?::[0-9]+)?$/.exec(origin);
	if (!match) return false;
	const parsed = parsePreviewHost(match[1] ?? "", config.PREVIEW_SUFFIX);
	if (!parsed || parsed.label !== label || !portAllowed(config, parsed.port)) {
		return false;
	}
	const host = previewHost(
		parsed.label,
		parsed.port,
		config.PREVIEW_SUFFIX.toLowerCase(),
	);
	return origin === previewOriginFor(config, host);
}

/**
 * The host a request is for, from Caddy's X-Forwarded-Host or the Host
 * header, or null (BROWSER-HANDLING.md §8). The whole authority must be ASCII
 * before it is lowercased, a port may only be the public one, and a trailing
 * dot is refused, so every authority accepted names one preview host.
 */
export function requestHost(
	config: ApiConfig,
	headers: Record<string, unknown>,
): string | null {
	const raw = headers["x-forwarded-host"] ?? headers.host;
	const value = Array.isArray(raw) ? raw[0] : raw;
	if (typeof value !== "string") return null;
	// An IPv6 literal or a userinfo part fails here too.
	const match = /^([A-Za-z0-9.-]+)(?::([0-9]+))?$/.exec(value);
	if (!match) return null;
	const [, host = "", port] = match;
	if (host.endsWith(".")) return null;
	if (port !== undefined && port !== String(previewPublicPort(config) ?? 443)) {
		return null;
	}
	return host.toLowerCase();
}

/** The answer to a preview grant: where to open it and its bootstrap URL. */
export function grantResponse(
	config: ApiConfig,
	host: string,
	ticket: string,
	expiresAt: Date,
): PreviewGrantResponse {
	const origin = previewOriginFor(config, host);
	return {
		previewOrigin: origin,
		bootstrapUrl: `${origin}/__portikus/bootstrap?t=${encodeURIComponent(ticket)}`,
		expiresAt: expiresAt.toISOString(),
	};
}
