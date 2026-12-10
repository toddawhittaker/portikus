import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Frame, Page, Request } from "@playwright/test";
import { headersOf } from "./helpers";
import { API_ORIGIN, WEB_ORIGIN } from "./ports";
import {
	authorizedTarget,
	authorizeHeaders,
	BRIDGE_PREFIX,
	bridgedPath,
	edgeOrigin,
	edgeRoute,
	PREVIEW_SUFFIX,
} from "./preview-edge";

/**
 * A stand-in for Caddy in front of preview hosts, for tests that open a
 * preview in the page (ADR 0018, BROWSER-HANDLING.md §10).
 *
 * A preview host such as `ws-1234abcd-5173.preview.localhost:5173` has no DNS
 * entry and no TLS certificate here, so `previewGateway` intercepts the
 * browser's requests to that host and does what Caddy would do:
 *
 *   - `/__portikus/frame/*` is the wrapper page an embedded preview opens
 *     (BROWSER-HANDLING.md §12.1), served from the build under the rules of
 *     the real Caddy route; see `frameAnswer`;
 *   - the bootstrap and reset go to the API, which consumes the bootstrap
 *     ticket, mints the preview-host session cookie and answers with a page
 *     that sends the browser on to the wrapper page, or to `/` for a preview
 *     opened in its own tab;
 *   - on the clearing host only the clearing page goes to the API and every
 *     other path is a 404 (BROWSER-HANDLING.md §7.4);
 *   - every other path is authorized by the API's `/preview/authorize`
 *     subrequest and then proxied through the relay that answer names to
 *     the little application the fake agent is really running.
 *
 * The bootstrap's page is handed to the browser as it is, so the browser
 * makes its own next request with its own `Sec-Fetch-*` headers, and Caddy's
 * rules for that path are answered for a real browser request.
 *
 * It also copies the rest of what the edge does (BROWSER-HANDLING.md
 * sections 10, 12, 14 and 16.4): the authorize subrequest carries `X-Portikus-Upgrade` and the
 * browser's `Origin`; every request and upgrade goes to the loopback relay
 * the answer names in `X-Portikus-Relay`, an answer with none is a 502, and
 * the header never reaches the application; the wrapper's authorize is
 * asked about `/` plus the query; `/__portikus/frame/config.json` names the
 * Portikus origin; and `Clear-Site-Data` is removed from every student
 * response (SPEC.md section 24.3, BROWSER-HANDLING.md section 16.4).
 * WebSockets go through `routeWebSocket`, authorized the same way.
 */

/**
 * The response headers worth passing on. Hop-by-hop headers such as
 * `connection` must never be replayed into a fulfilled response.
 */
const PASSED_HEADERS = [
	"content-type",
	"cache-control",
	"referrer-policy",
	"clear-site-data",
	"x-frame-options",
	"content-security-policy",
];

/**
 * The headers of a student application's answer that are passed on. This is
 * the same list without `Clear-Site-Data`, which the edge removes from every
 * student response, plus the `Location` of a redirect. The edge's own routes
 * keep `Clear-Site-Data`: Reset preview data relies on it.
 */
const STUDENT_HEADERS = [
	...PASSED_HEADERS.filter((name) => name !== "clear-site-data"),
	"location",
];

/** Where Caddy serves the wrapper page from; the web build writes it here. */
const FRAME_DIR = fileURLToPath(new URL("../apps/web/dist-frame", import.meta.url));
const FRAME_PREFIX = "/__portikus/frame";
/** The answer to this path names the Portikus origin; it is not a build file. */
const FRAME_CONFIG = "/config.json";

/**
 * Stop a run at once, with the reason, when the wrapper page was never built,
 * instead of letting every preview open a blank frame.
 */
export function requireFrameBuild(): void {
	if (!existsSync(resolve(FRAME_DIR, "index.html"))) {
		throw new Error(
			`the preview wrapper build is missing (${FRAME_DIR}/index.html): build the web app first with \`pnpm build\``,
		);
	}
}

/**
 * The wrapper page's policy. It must match the `handle /__portikus/frame/*`
 * block in infra/ansible/roles/caddy/templates/Caddyfile.j2; `frame-ancestors`
 * is the Portikus origin there too.
 */
function frameContentSecurityPolicy(): string {
	return (
		"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
		`connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${WEB_ORIGIN}`
	);
}

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".map": "application/json",
};

interface FrameRequest {
	method: string;
	host: string;
	pathname: string;
	/** The query string with its `?`, or an empty string. */
	search: string;
	cookie: string;
	/** `Sec-Fetch-Dest` and `Sec-Fetch-User` as the browser sent them, if at all. */
	fetchDest: string | null;
	fetchUser: string | null;
}

/**
 * The wrapper page as the real Caddy route answers it (the
 * `handle /__portikus/frame/*` block in the Caddyfile template, SPEC.md
 * section 24):
 *
 *   - GET and HEAD only, else 405;
 *   - a request whose `Sec-Fetch-Dest` is present and not `iframe` is
 *     refused with 403, so the page can only be framed; paths under
 *     `/__portikus/frame/assets/` are exempt, since the page's own scripts
 *     and styles arrive as script and style requests;
 *   - the same login check as the application path, for every request that
 *     gets past that; Caddy sends the request on unchanged and tells the
 *     check its address is `/` plus the request's query string; a refusal or
 *     the stopped page is passed back as is;
 *   - `config.json` is the one file that is not the build's: it names the
 *     Portikus origin the wrapper may talk to, and is not cached. The
 *     wrapper fetches it, so like the assets it is not a frame request;
 *   - the build's `index.html` for the folder, its assets by path, with the
 *     page's policy (`frame-ancestors` is the Portikus origin) and caching.
 */
export async function frameAnswer(
	request: FrameRequest,
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
	const none = (status: number, headers: Record<string, string> = {}) => ({
		status,
		headers,
		body: Buffer.alloc(0),
	});
	if (request.pathname === FRAME_PREFIX) {
		return none(308, { location: `${FRAME_PREFIX}/` });
	}
	if (request.method !== "GET" && request.method !== "HEAD") return none(405);
	const inside = request.pathname.slice(FRAME_PREFIX.length);
	const asset = inside.startsWith("/assets/");
	const config = inside === FRAME_CONFIG;
	if (!asset && !config && request.fetchDest !== null && request.fetchDest !== "iframe")
		return none(403);

	// Caddy forwards the request's own headers to the check, so a user-started
	// load still counts as activity (ADR 0032).
	const authorized = await fetch(`${API_ORIGIN}/preview/authorize`, {
		headers: {
			"x-forwarded-host": request.host,
			"x-forwarded-proto": "https",
			"x-forwarded-method": "GET",
			"x-forwarded-uri": `/${request.search}`,
			cookie: request.cookie,
			...(request.fetchDest === null ? {} : { "sec-fetch-dest": request.fetchDest }),
			...(request.fetchUser === null ? {} : { "sec-fetch-user": request.fetchUser }),
		},
		redirect: "manual",
	});
	if (!authorized.ok) {
		return {
			status: authorized.status,
			headers: headersOf(authorized, PASSED_HEADERS),
			body: Buffer.from(await authorized.arrayBuffer()),
		};
	}

	if (config) {
		return {
			status: 200,
			headers: {
				"content-type": "application/json",
				"content-security-policy": frameContentSecurityPolicy(),
				"cache-control": "private, no-cache",
			},
			body:
				request.method === "HEAD"
					? Buffer.alloc(0)
					: Buffer.from(JSON.stringify({ portikusOrigin: WEB_ORIGIN })),
		};
	}

	requireFrameBuild();
	const file = resolve(FRAME_DIR, inside === "/" ? "index.html" : inside.slice(1));
	// The URL parser has already removed dot segments; this keeps the check
	// true if a path ever arrives some other way.
	if (relative(FRAME_DIR, file).startsWith("..")) return none(404);
	let body: Buffer;
	try {
		body = await readFile(file);
	} catch {
		return none(404);
	}
	return {
		status: 200,
		headers: {
			"content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream",
			"content-security-policy": frameContentSecurityPolicy(),
			"cache-control": asset
				? "private, max-age=31536000, immutable"
				: "private, no-cache",
		},
		body: request.method === "HEAD" ? Buffer.alloc(0) : body,
	};
}

/**
 * The student's application inside an embedded preview. The Preview pane's
 * frame holds the wrapper page, and the wrapper holds the application in a
 * frame of its own.
 */
export function appFrameLocator(page: Page) {
	return page.frameLocator("[data-testid=preview-frame]").frameLocator("iframe.app");
}

/** The application's own document, where scripts run as preview code. */
export function appFrame(page: Page): Frame {
	const frame = page.frames().find((one) => {
		try {
			return (
				new URL(one.url()).hostname.endsWith(PREVIEW_SUFFIX) &&
				one.parentFrame()?.parentFrame() === page.mainFrame()
			);
		} catch {
			return false;
		}
	});
	if (!frame) throw new Error("the preview frame is not there");
	return frame;
}

/**
 * The preview session cookie, held here rather than in the browser.
 *
 * The supported deployment is same-site: Portikus and the preview suffix
 * share a registrable domain (BROWSER-HANDLING.md §7.1), so the
 * `SameSite=Strict` preview cookie is stored and sent for every request the
 * preview page makes, the wrapper's own scripts included. This development
 * environment cannot be same-site, because Portikus is on 127.0.0.1 and an IP
 * address has no subdomains, so Chromium treats those requests as cross-site
 * and drops the cookie. This jar stands in for the browser Portikus is really
 * deployed against. Nothing else is faked: every value in it came from the API.
 */
export function edgeCookieJar() {
	const jar = new Map<string, string>();
	return {
		/** The session cookie the edge is holding for a host. */
		held: (host: string) => jar.get(host),

		/** What the edge sends on: the browser's cookies plus the jar's. */
		withJar(host: string, browser: string): string {
			const names = browser
				.split(";")
				.map((one) => one.split("=")[0]?.trim() ?? "")
				.filter(Boolean);
			const held = jar.get(host);
			if (held === undefined || names.includes("portikus-preview")) return browser;
			return [browser, `portikus-preview=${held}`].filter(Boolean).join("; ");
		},

		/** Record what the API set or cleared for this host. */
		remember(host: string, response: Response): void {
			for (const line of response.headers.getSetCookie()) {
				const pair = line.split(";")[0] ?? "";
				const separator = pair.indexOf("=");
				if (pair.slice(0, separator).trim() !== "portikus-preview") continue;
				const value = pair.slice(separator + 1).trim();
				if (value === "") jar.delete(host);
				else jar.set(host, value);
			}
		},
	};
}

/** Whether a path is the wrapper page's route, which never reaches the application. */
function isFramePath(pathname: string): boolean {
	return pathname === FRAME_PREFIX || pathname.startsWith(`${FRAME_PREFIX}/`);
}

/**
 * What `Sec-Fetch-Dest` would be on a navigation. Chromium adds the `Sec-Fetch-*`
 * headers after Playwright has intercepted the request, so no route can read
 * them; the kind of navigation is the part that can be known. A sub-resource
 * (the wrapper's script and styles) is left as unknown.
 */
function navigationDest(request: Request): string | null {
	if (request.resourceType() !== "document") return null;
	return request.frame().parentFrame() === null ? "document" : "iframe";
}

/**
 * The site of a host name: an IP address is its own site, and a name is its
 * last two labels. Enough for the hosts this suite uses; a deployment's
 * browser uses the public suffix list.
 */
function siteOf(hostname: string): string {
	if (/^[\d.]+$/.test(hostname)) return hostname;
	return hostname.split(".").slice(-2).join(".");
}

/**
 * The `Sec-Fetch-Dest` and `Sec-Fetch-Site` a navigation would carry, which a
 * route handler cannot read (see `navigationDest`). The site compares the
 * request with the top-level page, as a browser does for a framed request.
 * A request with no known top page, such as the reset fetch from the
 * Portikus page, is compared with the page that made it.
 */
function fetchMetadata(request: Request): Record<string, string> {
	const dest = navigationDest(request);
	let top = request.frame();
	while (top.parentFrame() !== null) top = top.parentFrame() as Frame;
	const own = siteOf(new URL(request.url()).hostname);
	const from = siteOf(new URL(top.url() || request.url()).hostname);
	const site = dest === "document" ? "none" : own === from ? "same-site" : "cross-site";
	return {
		...(dest === null ? {} : { "sec-fetch-mode": "navigate", "sec-fetch-dest": dest }),
		"sec-fetch-site": site,
	};
}

/**
 * Ask the API for a reserved edge path as Caddy does, with exactly these
 * headers. Node's own fetch replaces `Sec-Fetch-Mode` with `cors`, which
 * would hide a browser's navigation from the clearing page's check.
 */
export function edgeRequest(
	path: string,
	headers: Record<string, string>,
): Promise<Response> {
	return new Promise((resolve, reject) => {
		const sent = httpRequest(`${API_ORIGIN}${path}`, { headers }, (answer) => {
			const chunks: Buffer[] = [];
			answer.on("data", (chunk: Buffer) => chunks.push(chunk));
			answer.on("end", () => {
				const received = new Headers();
				const raw = answer.rawHeaders;
				for (let at = 0; at + 1 < raw.length; at += 2) {
					received.append(raw[at] as string, raw[at + 1] as string);
				}
				resolve(
					new Response(Buffer.concat(chunks), {
						status: answer.statusCode ?? 502,
						headers: received,
					}),
				);
			});
			answer.on("error", reject);
		});
		sent.on("error", reject);
		sent.end();
	});
}

/**
 * The wrapper page's answer to a browser request for a wrapper path, with the
 * cookie the edge holds for it; null for any other path.
 */
export async function frameAnswerFor(
	request: Request,
	cookie: string,
): Promise<Awaited<ReturnType<typeof frameAnswer>> | null> {
	const url = new URL(request.url());
	if (!isFramePath(url.pathname)) return null;
	return frameAnswer({
		method: request.method(),
		host: url.host,
		pathname: url.pathname,
		search: url.search,
		cookie,
		fetchDest: navigationDest(request),
		// A route handler cannot read the browser's own Fetch Metadata, so a
		// user-started load is marked by `sendFetchMetadata`, whose header
		// override this request carries; Caddy forwards the real one.
		fetchUser: request.headers()["sec-fetch-user"] ?? null,
	});
}

// `ws` is a dependency of the API, not of the root. Node's own WebSocket can
// set neither `Host` nor a TLS check, and Caddy does both for the upstream.
const UpstreamSocket = createRequire(
	new URL("../apps/api/package.json", import.meta.url),
)("ws") as new (
	url: string,
	protocols: string[],
	options: {
		headers: Record<string, string>;
		rejectUnauthorized: boolean;
	},
) => {
	readonly readyState: number;
	on(event: "open", listener: () => void): void;
	on(event: "message", listener: (data: Buffer, isBinary: boolean) => void): void;
	on(event: "close", listener: (code: number, reason: Buffer) => void): void;
	on(event: "error", listener: () => void): void;
	send(data: string | Buffer): void;
	close(code?: number, reason?: string): void;
};
/** The `readyState` of a socket whose handshake is done and not yet closing. */
const SOCKET_OPEN = 1;

/** The close codes a WebSocket client may send: 1000 and 3000 to 4999. */
function clientCode(code: number | undefined): number | undefined {
	return code === 1000 || (code !== undefined && code >= 3000 && code <= 4999)
		? code
		: undefined;
}

/** The close codes a server may send: any but the ones reserved for the browser. */
function serverCode(code: number | undefined): number | undefined {
	return code !== undefined &&
		code >= 1000 &&
		code <= 4999 &&
		![1004, 1005, 1006, 1015].includes(code)
		? code
		: undefined;
}

/**
 * Stand in for Caddy for the browser's requests to preview hosts. Returns a
 * count of the requests that reached the student application, which is how a
 * test says the application itself was really fetched, and the answers it
 * handed the browser, since Chromium shows a test no `Clear-Site-Data` on an
 * answer that interception supplied. Pass the context rather than the page
 * when the preview opens in a new tab.
 */
export async function previewGateway(
	page: Page | BrowserContext,
	options: {
		browserCookies?: boolean;
		/** Drop the partitioned cookie of an embedded bootstrap, as Safari does. */
		refusePartitioned?: boolean;
	} = {},
): Promise<{
	app: number;
	answered: GatewayAnswer[];
	/** The preview cookie the edge holds for a host, as a `Cookie` header. */
	cookieFor(host: string): string;
}> {
	requireFrameBuild();
	const edgeJar = edgeCookieJar();
	const counts = {
		app: 0,
		answered: [] as GatewayAnswer[],
		cookieFor: (host: string) => edgeJar.withJar(host, ""),
	};
	// With browser cookies the browser alone keeps the preview cookie, as it
	// does in a deployment, and the API sees the Fetch Metadata it decides by.
	const jar = options.browserCookies
		? {
				withJar: (_host: string, browser: string) => browser,
				remember: () => undefined,
			}
		: edgeJar;

	/**
	 * Authorize one request and proxy it to where the answer sends it. `uri`
	 * is what the authorize subrequest is told the request is for, which keeps
	 * the bridge prefix; `path` is what the application is asked for.
	 */
	async function proxy(
		request: { host: string; uri: string; origin: string | null },
		path: string,
		cookie: string,
	): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
		const authorized = await fetch(`${API_ORIGIN}/preview/authorize`, {
			headers: authorizeHeaders({ ...request, cookie, upgrade: null }),
			redirect: "manual",
		});
		if (!authorized.ok) {
			return {
				status: authorized.status,
				headers: headersOf(authorized, PASSED_HEADERS),
				body: Buffer.from(await authorized.arrayBuffer()),
			};
		}
		const target = authorizedTarget(authorized.headers);
		if ("status" in target) {
			return { status: target.status, headers: {}, body: Buffer.alloc(0) };
		}
		counts.app += 1;
		// Only the host reaches the application: nothing Portikus-internal,
		// and none of the browser's own headers.
		const proxied = await fetch(`http://${target.address}${path}`, {
			headers: { host: request.host },
			redirect: "manual",
		});
		return {
			status: proxied.status,
			headers: headersOf(proxied, STUDENT_HEADERS),
			body: Buffer.from(await proxied.arrayBuffer()),
		};
	}

	await page.route(
		(url) => url.hostname.endsWith(PREVIEW_SUFFIX),
		async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			const host = url.host;
			const fromBrowser = (await request.headerValue("cookie")) ?? "";
			const cookie = jar.withJar(host, fromBrowser);
			const path = `${url.pathname}${url.search}`;

			const answer = (response: {
				status: number;
				headers?: Record<string, string>;
				body?: Buffer;
			}) => {
				counts.answered.push({
					url,
					status: response.status,
					headers: response.headers ?? {},
				});
				return route.fulfill(response);
			};
			// Reserved paths never reach the student application
			// (BROWSER-HANDLING.md §7.4, §12).
			const routed = edgeRoute(url.hostname, url.pathname);
			if (routed === "not-found") return answer({ status: 404 });
			if (routed === "api") {
				const reserved = await edgeRequest(path, {
					"x-forwarded-host": host,
					"x-forwarded-proto": "https",
					cookie,
					...(options.browserCookies ? fetchMetadata(request) : {}),
				});
				jar.remember(host, reserved);
				const headers = headersOf(reserved, PASSED_HEADERS);
				const setCookie = reserved.headers
					.getSetCookie()
					.filter(
						(line) => !(options.refusePartitioned && /;\s*Partitioned/i.test(line)),
					);
				if (setCookie.length > 0) headers["set-cookie"] = setCookie.join("\n");

				// A Portikus page, the bootstrap's included, passed straight through.
				return answer({
					status: reserved.status,
					headers,
					body: Buffer.from(await reserved.arrayBuffer()),
				});
			}

			const wrapper = await frameAnswerFor(request, cookie);
			if (wrapper) return answer(wrapper);
			const origin = await request.headerValue("origin");

			// The same-origin bridge to another port of the workspace: the
			// authorize subrequest still sees the prefix, the application
			// does not. Anything else under the prefix that is not a port
			// and a slash is a 404 here, not the API's refusal.
			if (url.pathname.startsWith(BRIDGE_PREFIX)) {
				const stripped = bridgedPath(url.pathname);
				if (stripped === null) return answer({ status: 404 });
				const bridged = await proxy(
					{ host, uri: path, origin },
					`${stripped}${url.search}`,
					cookie,
				);
				return answer(bridged);
			}
			const app = await proxy({ host, uri: path, origin }, path, cookie);
			return answer(app);
		},
	);

	// A WebSocket the page opens to a preview host: authorized like an HTTP
	// request with `X-Portikus-Upgrade`, then joined to the address the answer
	// names, each side closing when the other does. `connectToServer` can only
	// reach the URL the page used, so the server side is a client of our own.
	await page.routeWebSocket(
		(url) => url.hostname.endsWith(PREVIEW_SUFFIX),
		async (socket) => {
			const url = new URL(socket.url());
			const host = url.host;
			const path = `${url.pathname}${url.search}`;
			const queued: (string | Buffer)[] = [];
			let server: InstanceType<typeof UpstreamSocket> | undefined;
			let closed = false;
			socket.onMessage((message) => {
				if (server?.readyState === SOCKET_OPEN) server.send(message);
				else queued.push(message);
			});
			socket.onClose((code, reason) => {
				if (closed) return;
				closed = true;
				const sendable = clientCode(code);
				if (sendable === undefined) server?.close();
				else server?.close(sendable, reason);
			});
			const refuse = (code: number, reason: string) => {
				closed = true;
				return socket.close({ code, reason });
			};
			// Anything under the bridge prefix that is not a port and a slash is
			// a 404 at the edge, before the API is asked.
			const stripped = url.pathname.startsWith(BRIDGE_PREFIX)
				? bridgedPath(url.pathname)
				: undefined;
			if (stripped === null) return refuse(1008, "404");

			// The browser's own cookie for this host: held by the edge, or, as
			// in a deployment, by the browser, which `cookies()` reads.
			const context = "context" in page ? page.context() : page;
			const browserCookie = options.browserCookies
				? (await context.cookies(`http://${host}/`))
						.map(({ name, value }) => `${name}=${value}`)
						.join("; ")
				: "";
			const cookie = jar.withJar(host, browserCookie);
			// A socket's script is on the preview origin itself, which is the
			// `Origin` it sends; the route cannot see another one.
			const origin = `http://${host}`;
			const authorized = await fetch(`${API_ORIGIN}/preview/authorize`, {
				headers: authorizeHeaders({
					host,
					uri: path,
					cookie,
					origin,
					upgrade: "websocket",
				}),
				redirect: "manual",
			});
			if (!authorized.ok) return refuse(1008, String(authorized.status));
			const target = authorizedTarget(authorized.headers);
			if ("status" in target) return refuse(1008, String(target.status));
			counts.app += 1;

			// Like Caddy, the application is asked for the path without the bridge
			// prefix, over the scheme it speaks, as the preview host.
			const upstreamPath = stripped === undefined ? path : `${stripped}${url.search}`;
			server = new UpstreamSocket(
				`${target.scheme === "https" ? "wss" : "ws"}://${target.address}${upstreamPath}`,
				socket.protocols(),
				{
					headers: { origin: edgeOrigin(origin), host },
					rejectUnauthorized: false,
				},
			);
			server.on("open", () => {
				for (const message of queued.splice(0)) server?.send(message);
			});
			server.on("message", (data, isBinary) => {
				if (!closed) socket.send(isBinary ? data : data.toString());
			});
			server.on("close", (code, reason) => {
				if (closed) return;
				closed = true;
				void socket.close({ code: serverCode(code), reason: reason.toString() });
			});
			server.on("error", () => {
				if (!closed) void refuse(1011, "the application did not answer");
			});
		},
	);

	return counts;
}

/** An event stream held open through the edge, as a dev server's live reload is. */
export interface EdgeStream {
	/** When the stream closed, or null while it is open. */
	closedAt(): number | null;
	close(): void;
}

/**
 * Open a long-lived request to a preview through the edge the way Caddy
 * would, from Node rather than the browser, since a route handler cannot
 * stream a response: authorize it, then send it to the relay the answer
 * names. Resolves with the held stream once its first bytes arrive, or with
 * the status of a refusal.
 */
export async function edgeStream(request: {
	host: string;
	path: string;
	cookie: string;
}): Promise<EdgeStream | { status: number }> {
	const authorized = await fetch(`${API_ORIGIN}/preview/authorize`, {
		headers: authorizeHeaders({
			host: request.host,
			uri: request.path,
			cookie: request.cookie,
			origin: null,
			upgrade: null,
		}),
		redirect: "manual",
	});
	await authorized.arrayBuffer();
	if (!authorized.ok) return { status: authorized.status };
	const target = authorizedTarget(authorized.headers);
	if ("status" in target) return target;
	const [relayHost, relayPort] = target.address.split(":");
	return new Promise((resolve, reject) => {
		let closed: number | null = null;
		const sent = httpRequest(
			{
				host: relayHost,
				port: Number(relayPort),
				path: request.path,
				headers: { host: request.host },
				agent: false,
			},
			(answer) => {
				const stream: EdgeStream = {
					closedAt: () => closed,
					close: () => sent.destroy(),
				};
				answer.once("data", () => resolve(stream));
				answer.on("error", () => undefined);
			},
		);
		sent.on("close", () => {
			closed ??= Date.now();
			reject(new Error("the stream closed before it said anything"));
		});
		sent.on("error", () => undefined);
		sent.end();
	});
}
