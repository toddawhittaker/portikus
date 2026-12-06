import { createRequire } from "node:module";
import type { Dispatcher, ProxyAgent as ProxyAgentType } from "undici";
import { readableToWeb } from "./readable-to-web.js";

/** The `fetch` shape `openid-client` and `jose` accept through `customFetch`. */
export type OutboundFetch = (url: string, init: RequestInit) => Promise<Response>;

// undici's package entry installs its own global fetch dispatcher when it
// loads, which would change every other fetch in the process (such as the
// agent client's). The ProxyAgent and request modules on their own do not,
// so only they are loaded, and requests go through them rather than a fetch.
// Internal paths of undici 8.11.2, pinned; outbound-fetch tests fail if a bump moves them.
const requireUndici = createRequire(import.meta.url);
const ProxyAgent = requireUndici(
	"undici/lib/dispatcher/proxy-agent.js",
) as typeof ProxyAgentType;
const request = requireUndici("undici/lib/api/api-request.js") as (
	this: Dispatcher,
	options: Dispatcher.RequestOptions,
) => Promise<Dispatcher.ResponseData>;
// ProxyAgent opens an https tunnel with Dispatcher.prototype.connect, which
// only undici's package entry attaches; without it every https request fails.
const DispatcherClass = requireUndici("undici/lib/dispatcher/dispatcher.js") as {
	prototype: { connect?: unknown };
};
DispatcherClass.prototype.connect ??= requireUndici("undici/lib/api/api-connect.js");

// Statuses whose Response must have no body.
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** Request headers as the plain object undici's `request` takes. */
function plainHeaders(init: RequestInit["headers"]): Record<string, string> {
	const headers: Record<string, string> = {};
	new Headers(init).forEach((value, name) => {
		headers[name] = value;
	});
	return headers;
}

/** Response headers from undici's `request` as a fetch `Headers`, keeping repeated values. */
function webHeaders(raw: Dispatcher.ResponseData["headers"]): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(raw)) {
		if (Array.isArray(value)) {
			for (const item of value) headers.append(name, item);
		} else if (value !== undefined) {
			headers.set(name, value);
		}
	}
	return headers;
}

/** What a caller may send to its destination (SPEC.md section 24.1, "Outbound requests"). */
export type OutboundCredential =
	| "none"
	| "client-secret"
	| "signed-assertion"
	| "bearer-token"
	| "provider-key"
	| "app-token"
	| "secret-url"
	| "smtp-password";

interface DestinationRow {
	name: string;
	/** Who sets the address: the operator's files, the admin pages, or the LMS. */
	source: string;
	credential: OutboundCredential;
	timeoutMs: number;
}

/** A row for a caller that speaks HTTP through {@link createOutboundFetch}. */
export interface HttpDestination extends DestinationRow {
	transport: "http";
	/** The response body past this many bytes fails the call. */
	maxBytes: number;
}

/** A row for an SMTP send: nodemailer goes through the same proxy with this timeout. */
export interface SmtpDestination extends DestinationRow {
	transport: "smtp";
}

export type OutboundDestination = HttpDestination | SmtpDestination;

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * Every call that leaves the site, one row per caller (SPEC.md section 24.1,
 * "Outbound requests"; ADRs 0027 and 0052). Certificate issuing (Caddy's
 * ACME) and the preview framing probe do not use Node fetch, so they have
 * no row here.
 */
export const OUTBOUND_DESTINATIONS = {
	oidcSignIn: {
		transport: "http",
		name: "OIDC sign-in",
		source: "OIDC_ISSUER_URL and its discovery document",
		credential: "client-secret",
		timeoutMs: 10_000,
		maxBytes: 1 * MIB,
	},
	ltiKeySet: {
		transport: "http",
		name: "LTI key set",
		source: "the LTI platforms file",
		credential: "none",
		timeoutMs: 5_000,
		maxBytes: 64 * KIB,
	},
	ltiToken: {
		transport: "http",
		name: "LTI roster token",
		source: "the LTI platforms file",
		credential: "signed-assertion",
		timeoutMs: 10_000,
		maxBytes: 64 * KIB,
	},
	ltiRoster: {
		transport: "http",
		name: "LMS roster (NRPS)",
		source: "the launch, on an origin the LTI platforms file approves",
		credential: "bearer-token",
		timeoutMs: 10_000,
		maxBytes: 4 * MIB,
	},
	aiProvider: {
		transport: "http",
		name: "AI provider",
		source: "the AI settings page",
		credential: "provider-key",
		// A whole streamed step, not one short request: an assistant reply of
		// 4096 tokens from a slow self-hosted server, at 8 tokens a second, fits.
		timeoutMs: 600_000,
		maxBytes: 16 * MIB,
	},
	priceCheck: {
		transport: "http",
		name: "Model price check",
		source: "the AI settings page",
		credential: "none",
		timeoutMs: 20_000,
		maxBytes: 2 * MIB,
	},
	alertWebhook: {
		transport: "http",
		name: "Alert webhook and Teams",
		source: "the notification settings file",
		credential: "secret-url",
		timeoutMs: 10_000,
		maxBytes: 64 * KIB,
	},
	alertPushover: {
		transport: "http",
		name: "Alert Pushover",
		source: "the notification settings file",
		credential: "app-token",
		timeoutMs: 10_000,
		maxBytes: 64 * KIB,
	},
	alertNtfy: {
		transport: "http",
		name: "Alert ntfy",
		source: "the notification settings file",
		credential: "bearer-token",
		timeoutMs: 10_000,
		maxBytes: 64 * KIB,
	},
	alertEmail: {
		transport: "smtp",
		name: "Alert email",
		source: "the notification settings file",
		credential: "smtp-password",
		timeoutMs: 10_000,
	},
	accountEmail: {
		transport: "smtp",
		name: "Account email",
		source: "the notification settings file",
		credential: "smtp-password",
		timeoutMs: 10_000,
	},
} as const satisfies Record<string, OutboundDestination>;

/** A response body that passed its destination's `maxBytes`. */
export class OutboundBodyTooLargeError extends Error {
	constructor(destination: HttpDestination) {
		super(
			`the ${destination.name} response is larger than ${destination.maxBytes} bytes`,
		);
		this.name = "OutboundBodyTooLargeError";
	}
}

/** The response with a body that errors, and stops reading, past `maxBytes`. */
function capBody(response: Response, destination: HttpDestination): Response {
	if (!response.body || NULL_BODY_STATUSES.has(response.status)) return response;
	const reader = response.body.getReader();
	let total = 0;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) {
				controller.close();
				return;
			}
			total += value.byteLength;
			if (total > destination.maxBytes) {
				controller.error(new OutboundBodyTooLargeError(destination));
				await reader.cancel().catch(() => {});
				return;
			}
			controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
	return new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

/** One request through the forward proxy, as a fetch `Response`. */
function viaProxy(agent: ProxyAgentType): OutboundFetch {
	return async (url, init) => {
		const target = new URL(url);
		const headers = plainHeaders(init.headers);
		// The libraries send only strings or form parameters as bodies.
		const body =
			init.body === undefined || init.body === null ? undefined : String(init.body);
		// undici's request never follows a redirect: a 3xx comes back as it is.
		const answer = await request.call(agent, {
			origin: target.origin,
			path: `${target.pathname}${target.search}`,
			method: (init.method ?? "GET") as "GET",
			headers,
			body,
			signal: init.signal ?? undefined,
		});
		const responseHeaders = webHeaders(answer.headers);
		if (NULL_BODY_STATUSES.has(answer.statusCode)) {
			answer.body.resume();
			return new Response(null, {
				status: answer.statusCode,
				headers: responseHeaders,
			});
		}
		return new Response(readableToWeb(answer.body), {
			status: answer.statusCode,
			headers: responseHeaders,
		});
	};
}

/** Development and tests only: config refuses production without a proxy. */
const direct: OutboundFetch = (url, init) =>
	fetch(url, { ...init, redirect: "manual" });

/**
 * The fetch for requests that leave the site (SPEC.md section 24.1,
 * "Outbound requests"; ADR 0027). With a proxy URL every request goes
 * through that forward proxy; without one it is a direct fetch, which only
 * development and tests can configure. A redirect is never followed: the 3xx
 * comes back to the caller, which treats it as a failure. The destination's
 * timeout aborts the call, and a body past its `maxBytes` errors.
 */
export function createOutboundFetch(
	proxyUrl: string | null | undefined,
	destination: HttpDestination,
): OutboundFetch {
	const send = proxyUrl ? viaProxy(new ProxyAgent(proxyUrl)) : direct;
	return async (url, init) => {
		const timeout = AbortSignal.timeout(destination.timeoutMs);
		const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
		return capBody(await send(url, { ...init, signal }), destination);
	};
}
