import { basename } from "node:path";
import {
	contentDisposition,
	MAX_EDITOR_FILE_BYTES,
	ProjectPath,
	TreeAfter,
} from "@portikus/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AGENT_TIMEOUT_MS, readBounded } from "../agent-client.js";
import { sendError } from "../http.js";
import { cappedDownload, DOWNLOAD_RELAY_LIMIT } from "./capped-download.js";

/** An editor read: the file's bytes, buffered under the editor cap (SPEC.md §11.6). */
const EDITOR_READ_TIMEOUT_MS = 30_000;

/** A download has no total limit, but it may not stop sending for longer than this. */
export const DOWNLOAD_IDLE_MS = 60_000;

/** The agent's answer to an upload is one short JSON object. */
export const UPLOAD_ACK_LIMIT_BYTES = 64 * 1024;
export const UPLOAD_ACK_TIMEOUT_MS = 30_000;

/** File reads and writes one workspace may have streaming through the API at once. */
const MAX_RELAYS_PER_WORKSPACE = 4;

/** Raw file relays in flight, by workspace. Per API process, as the pilot runs one (ADR 0010). */
const relaysInFlight = new Map<string, number>();

/**
 * Claim one of the workspace's relay slots for as long as `reply` is open,
 * so a student cannot pile up browser, API and agent connections
 * (SPEC.md §24.2). The slot comes back when the response closes, whether it
 * finished or the browser went away. Returns a signal that fires at that
 * moment, so the agent request is dropped with the browser; null after
 * answering 429, or when the browser has already gone.
 */
export function claimRelay(
	workspaceId: string,
	reply: FastifyReply,
): AbortSignal | null {
	if (reply.raw.destroyed) return null;
	const held = relaysInFlight.get(workspaceId) ?? 0;
	if (held >= MAX_RELAYS_PER_WORKSPACE) {
		sendError(
			reply,
			429,
			"TOO_MANY_RELAYS",
			"Too many file transfers are running in this workspace. Wait for one to finish.",
		);
		return null;
	}
	relaysInFlight.set(workspaceId, held + 1);
	const closed = new AbortController();
	reply.raw.once("close", () => {
		const left = (relaysInFlight.get(workspaceId) ?? 1) - 1;
		if (left > 0) relaysInFlight.set(workspaceId, left);
		else relaysInFlight.delete(workspaceId);
		closed.abort();
	});
	return closed.signal;
}

export interface HeadersDeadline {
	signal: AbortSignal;
	abort: () => void;
	clear: () => void;
}

/**
 * A budget for the agent's response headers alone; the body has a budget of
 * its own. A wedged agent must not hold a control-plane connection open
 * (SPEC.md §24.6). `cancel`, when given, drops the request early, as when the
 * browser goes away.
 */
export function headersDeadline(cancel?: AbortSignal): HeadersDeadline {
	const controller = new AbortController();
	const abort = () => controller.abort();
	const timer = setTimeout(abort, AGENT_TIMEOUT_MS);
	if (cancel?.aborted) abort();
	cancel?.addEventListener("abort", abort, { once: true });
	return {
		signal: controller.signal,
		abort,
		clear: () => clearTimeout(timer),
	};
}

/**
 * `body`, passed through unchanged, calling `abort` once no chunk has
 * arrived for `idleMs`. Aborting the agent request errors the body, which
 * ends the relay and frees its connections.
 */
export function idleWatch(
	body: ReadableStream<Uint8Array>,
	idleMs: number,
	abort: () => void,
): ReadableStream<Uint8Array> {
	const timer = setTimeout(abort, idleMs);
	timer.unref();
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				timer.refresh();
				controller.enqueue(chunk);
			},
			flush() {
				clearTimeout(timer);
			},
		}),
	);
}

/**
 * The content type the browser is given. Student content must never be
 * served as HTML on the control-plane origin, so the agent's own value is
 * never relayed: it is plain text or bytes, nothing else (SPEC.md §24.3).
 */
function pinnedType(value: string | null): string {
	const media = (value ?? "").split(";")[0]?.trim().toLowerCase();
	return media === "text/plain"
		? "text/plain; charset=utf-8"
		: "application/octet-stream";
}

/**
 * The types the file viewer shows in the page, by file extension, exactly
 * the extensions of `viewerKind` in the web app. Nothing else is ever
 * served inline, and never as HTML.
 */
export const INLINE_TYPES: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	ico: "image/x-icon",
	bmp: "image/bmp",
	avif: "image/avif",
	apng: "image/apng",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	m4a: "audio/mp4",
	flac: "audio/flac",
	mp4: "video/mp4",
	webm: "video/webm",
	ogv: "video/ogg",
};

/** The inline content type for `path`, or null when the viewer does not show it. */
export function inlineType(path: string): string | null {
	const name = basename(path);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return null;
	return INLINE_TYPES[name.slice(dot + 1).toLowerCase()] ?? null;
}

/**
 * The policy on an inline file. `sandbox` gives a document an opaque origin
 * with no script, so an SVG opened on its own cannot reach the session or
 * the page; the rest stops it loading anything but its own inline styles
 * and data images (SPEC.md §24.3).
 */
export const INLINE_CSP =
	"sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

/**
 * The project-relative path from the query. Every path is checked here as
 * well as in the agent, so a traversal attempt never leaves the control
 * plane (SPEC.md §11.1, §24.6). The tree of the project root is the one
 * empty path the API accepts.
 */
export function queryPath(
	request: FastifyRequest,
	reply: FastifyReply,
	options: { allowRoot: boolean },
): string | null {
	const query = (request.query ?? {}) as { path?: unknown };
	const raw = query.path === undefined ? "" : query.path;
	if (typeof raw !== "string") {
		sendError(reply, 400, "VALIDATION_FAILED", "path must be a string");
		return null;
	}
	if (raw === "") {
		if (options.allowRoot) return "";
		sendError(reply, 400, "VALIDATION_FAILED", "path is required");
		return null;
	}
	const parsed = ProjectPath.safeParse(raw);
	if (!parsed.success) {
		sendError(reply, 400, "VALIDATION_FAILED", "that path is not inside the project");
		return null;
	}
	return parsed.data;
}

/** The agent query for one tree listing, or null after answering 400. */
export function treeQuery(
	request: FastifyRequest,
	reply: FastifyReply,
): { path: string; after?: string } | null {
	const path = queryPath(request, reply, { allowRoot: true });
	if (path === null) return null;
	const rawAfter = (request.query as { after?: unknown }).after;
	if (rawAfter === undefined) return { path };
	const after = TreeAfter.safeParse(rawAfter);
	if (!after.success) {
		sendError(reply, 400, "VALIDATION_FAILED", "that listing token is not valid");
		return null;
	}
	return { path, after: after.data };
}

/**
 * The agent's etag, or null when it is neither a quoted entity tag of
 * printable ASCII nor the bare SHA-256 hex the agent sends; an untrusted
 * agent must not choose what lands in the header.
 */
export function relayedEtag(value: string | null): string | null {
	if (value === null) return null;
	const quoted = /^(W\/)?"[\x21\x23-\x7e]{0,128}"$/.test(value);
	return quoted || /^[0-9a-f]{64}$/.test(value) ? value : null;
}

/** The agent's content-length, or null when it is not plain digits. */
export function relayedLength(value: string | null): string | null {
	return value !== null && /^\d+$/.test(value) ? value : null;
}

/** The headers the viewer, the download and the editor's conditional save each need. */
function fileHeaders(
	reply: FastifyReply,
	response: Response,
	path: string,
	download: boolean,
	inline: string | null,
) {
	const etag = relayedEtag(response.headers.get("etag"));
	if (etag) reply.header("etag", etag);
	// The editor saves conditionally on this etag, so nothing between
	// here and the browser may rewrite it. Caddy's gzip compression
	// otherwise appends "-gzip" to the etag, the next save sends that
	// back as If-Match, and the agent refuses a save nobody conflicted
	// with (SPEC.md §13.5). A student's file is never stored by a cache
	// either, so this names no-store itself: Caddy adds its own only when
	// the header is absent.
	reply.header("cache-control", "private, no-store, no-transform");
	if (download) {
		// The name comes from the path the student asked for, quoted and
		// escaped here rather than anywhere near a shell.
		reply.header("content-disposition", contentDisposition(basename(path)));
	}
	if (inline) {
		reply.header("x-content-type-options", "nosniff");
		reply.header("content-security-policy", INLINE_CSP);
		reply.type(inline);
	} else {
		reply.type(pinnedType(response.headers.get("content-type")));
	}
}

// Relays the agent's file stream with the headers the viewer and the
// download each need.
export async function sendFile(
	reply: FastifyReply,
	response: Response,
	body: ReadableStream<Uint8Array>,
	path: string,
	download: boolean,
	inline: string | null,
) {
	const length = relayedLength(response.headers.get("content-length"));
	if (Number(length) > DOWNLOAD_RELAY_LIMIT) {
		await body.cancel();
		reply.header("cache-control", "private, no-store, no-transform");
		return sendError(
			reply,
			413,
			"FILE_TOO_LARGE",
			"That file is larger than the download limit.",
		);
	}
	fileHeaders(reply, response, path, download, inline);
	if (length) reply.header("content-length", length);
	return reply.send(cappedDownload(body));
}

/**
 * Sends a file the editor opens. The body is read whole under the editor cap
 * and its own time budget, so a misbehaving agent cannot push more than the
 * editor takes or hold the relay open (SPEC.md §11.6, §24.2).
 */
export async function sendEditorFile(
	reply: FastifyReply,
	response: Response,
	path: string,
) {
	let body: Buffer | null;
	try {
		body = await readBounded(response, MAX_EDITOR_FILE_BYTES, EDITOR_READ_TIMEOUT_MS);
	} catch {
		return sendError(
			reply,
			503,
			"AGENT_UNAVAILABLE",
			"The workspace agent did not send the whole file.",
		);
	}
	if (body === null) {
		return sendError(
			reply,
			413,
			"FILE_TOO_LARGE",
			"That file is too large to open here. Download it instead.",
		);
	}
	fileHeaders(reply, response, path, false, null);
	return reply.send(body);
}
