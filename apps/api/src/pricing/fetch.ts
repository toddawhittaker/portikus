import type { ApiConfig } from "@portikus/config";
import { isAiBaseUrl } from "@portikus/contracts";
import {
	createOutboundFetch,
	OUTBOUND_DESTINATIONS,
	OutboundBodyTooLargeError,
	type OutboundFetch,
} from "@portikus/observability";
import { isSiteOwnHost } from "../ai/settings.js";

const ROW = OUTBOUND_DESTINATIONS.priceCheck;
export const SOURCE_MAX_BYTES = ROW.maxBytes;
const MAX_REDIRECTS = 3;

type SourceFetchError =
	| "refused"
	| "unreachable"
	| "too-large"
	| "bad-redirect"
	| "timeout";

export type SourcePage =
	| { ok: true; html: string }
	| { ok: false; error: SourceFetchError }
	/** The page moved, and the address it moved to could not be read. */
	| { ok: false; error: "moved"; to: string };

export type SourceFetchOptions = {
	/** Requests leave through the server proxy (ADR 0027). */
	outbound: OutboundFetch;
	/** The e2e fake: read `<origin>/__page?url=` directly, under the same row, instead. */
	testBaseUrl?: string | undefined;
	/** The site's own hosts, which no redirect may reach. */
	site: Pick<ApiConfig, "PUBLIC_URL" | "PREVIEW_SUFFIX">;
	timeoutMs?: number;
};

async function readCapped(response: Response): Promise<string | null> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		// The row's own limit may stop the body first, when it comes in one piece.
		const read = await reader.read().catch((error: unknown) => {
			if (error instanceof OutboundBodyTooLargeError) return null;
			throw error;
		});
		if (read === null) return null;
		const { done, value } = read;
		if (done) break;
		size += value.byteLength;
		if (size > SOURCE_MAX_BYTES) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function getPage(
	url: string,
	fetchFn: OutboundFetch,
	signal: AbortSignal,
	redirectAllowed: (next: string) => boolean,
): Promise<SourcePage> {
	let current = url;
	for (let hop = 0; ; hop++) {
		let response: Response;
		try {
			response = await fetchFn(current, {
				method: "GET",
				headers: { accept: "text/html,text/plain" },
				redirect: "manual",
				signal,
			});
		} catch (error) {
			// After a redirect the new host is most likely not on the proxy's list.
			if (hop > 0 && !signal.aborted) return { ok: false, error: "moved", to: current };
			throw error;
		}
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			const location = response.headers.get("location");
			if (!location || hop >= MAX_REDIRECTS)
				return { ok: false, error: "bad-redirect" };
			const next = new URL(location, current).href;
			if (!redirectAllowed(next)) return { ok: false, error: "bad-redirect" };
			current = next;
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel();
			return hop > 0
				? { ok: false, error: "moved", to: current }
				: { ok: false, error: "refused" };
		}
		const html = await readCapped(response);
		return html === null ? { ok: false, error: "too-large" } : { ok: true, html };
	}
}

/**
 * Read one pricing source: https only, a time limit, a size limit and at
 * most three redirects, each to a public https host other than this site
 * (SPEC.md section 24.1). A failure is a
 * code, never the page or the proxy's answer.
 */
export async function fetchSource(
	url: string,
	options: SourceFetchOptions,
): Promise<SourcePage> {
	if (new URL(url).protocol !== "https:") return { ok: false, error: "refused" };
	const signal = AbortSignal.timeout(options.timeoutMs ?? ROW.timeoutMs);
	try {
		if (options.testBaseUrl) {
			const origin = new URL(options.testBaseUrl).origin;
			const page = `${origin}/__page?url=${encodeURIComponent(url)}`;
			const httpsOnly = (next: string) => new URL(next).protocol === "https:";
			return await getPage(page, createOutboundFetch(null, ROW), signal, httpsOnly);
		}
		// Each hop meets the rules a saved address does: https, a public host,
		// and never this site itself (SPEC.md section 24.1).
		const safe = (next: string) =>
			isAiBaseUrl(next) && !isSiteOwnHost(next, options.site);
		return await getPage(url, options.outbound, signal, safe);
	} catch {
		return { ok: false, error: signal.aborted ? "timeout" : "unreachable" };
	}
}
