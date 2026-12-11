import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
	hostRefusalFrom,
	MAX_REFUSAL_BODY_BYTES,
	probeEmbeddable,
	verdictFromHeaders,
} from "./embeddable.js";

const PORTIKUS = "https://portikus.example.edu";
/** The public name the student's browser would use for the preview. */
const PREVIEW_HOST = "alice-5173.preview.portikus.example.edu";

function headers(pairs: Record<string, string>): Headers {
	return new Headers(pairs);
}

test("an application with no framing headers may be embedded", () => {
	expect(verdictFromHeaders(headers({}), PORTIKUS)).toEqual({ embeddable: true });
});

test.each([
	["DENY", false],
	["deny", false],
	[" SAMEORIGIN ", false],
	["sameorigin", false],
	["ALLOWALL", true],
])("X-Frame-Options %s", (value, embeddable) => {
	const verdict = verdictFromHeaders(headers({ "x-frame-options": value }), PORTIKUS);
	expect(verdict.embeddable).toBe(embeddable);
	if (!embeddable) expect(verdict.reason).toBe("x-frame-options");
});

test.each([
	["frame-ancestors 'none'", false],
	["frame-ancestors 'self'", false],
	["frame-ancestors https://other.example", false],
	["frame-ancestors *", true],
	["frame-ancestors https://portikus.example.edu", true],
	["frame-ancestors http://portikus.example.edu", false],
	["default-src 'self'; frame-ancestors https://portikus.example.edu", true],
	["default-src 'self'; frame-ancestors 'none'", false],
	["default-src 'self'", true],
	["frame-ancestors", false],
	["frame-ancestors https:", false],
])("CSP %s", (value, embeddable) => {
	const verdict = verdictFromHeaders(
		headers({ "content-security-policy": value }),
		PORTIKUS,
	);
	expect(verdict.embeddable).toBe(embeddable);
	if (!embeddable && !value.startsWith("default-src 'self'")) {
		expect(verdict.reason).toBe("frame-ancestors");
	}
});

test.each([
	// Undici joins repeated headers with a comma; every policy applies.
	["frame-ancestors https://portikus.example.edu, frame-ancestors 'none'", false],
	["frame-ancestors 'none', frame-ancestors https://portikus.example.edu", false],
	[
		"frame-ancestors https://portikus.example.edu, frame-ancestors https://portikus.example.edu",
		true,
	],
	["default-src 'self', frame-ancestors https://portikus.example.edu", true],
	[
		"frame-ancestors https://portikus.example.edu; report-uri /r, frame-ancestors 'self'",
		false,
	],
])("every frame-ancestors directive must allow us: %s", (value, embeddable) => {
	const verdict = verdictFromHeaders(
		headers({ "content-security-policy": value }),
		PORTIKUS,
	);
	expect(verdict.embeddable).toBe(embeddable);
	if (!embeddable) expect(verdict.reason).toBe("frame-ancestors");
});

test.each([
	["ALLOWALL, DENY", false],
	["DENY, ALLOWALL", false],
	["allowall, sameorigin", false],
	["ALLOWALL, ALLOWALL", true],
])("X-Frame-Options joined with commas: %s", (value, embeddable) => {
	const verdict = verdictFromHeaders(headers({ "x-frame-options": value }), PORTIKUS);
	expect(verdict.embeddable).toBe(embeddable);
	if (!embeddable) expect(verdict.reason).toBe("x-frame-options");
});

test("a SAMEORIGIN application is refused even though it allows its own origin", () => {
	// The preview runs on its own host, so the Portikus page is never the
	// application's origin (BROWSER-HANDLING.md §12).
	const verdict = verdictFromHeaders(
		headers({ "x-frame-options": "SAMEORIGIN" }),
		PORTIKUS,
	);
	expect(verdict).toEqual({ embeddable: false, reason: "x-frame-options" });
});

// ── The probe itself, against a real HTTP server ──

let server: Server | null = null;

async function listen(
	handler: (
		method: string,
		url: string,
		host: string,
	) => { status: number; headers: Record<string, string>; body?: string },
): Promise<string> {
	server = createServer((request, response) => {
		const answer = handler(
			request.method ?? "GET",
			request.url ?? "/",
			request.headers.host ?? "",
		);
		response.writeHead(answer.status, answer.headers);
		response.end(answer.body ?? "");
	});
	await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return `127.0.0.1:${port}`;
}

afterEach(async () => {
	if (server) await new Promise((resolve) => server?.close(resolve));
	server = null;
});

test("the probe reads the framing headers of a live application", async () => {
	const seen: string[] = [];
	const upstream = await listen((method) => {
		seen.push(method);
		return { status: 200, headers: { "x-frame-options": "DENY" } };
	});
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "x-frame-options",
	});
	expect(seen).toEqual(["HEAD"]);
});

test("an application that refuses HEAD is asked with GET instead", async () => {
	const seen: string[] = [];
	const upstream = await listen((method) => {
		seen.push(method);
		if (method === "HEAD")
			return { status: 405, headers: {} as Record<string, string> };
		return {
			status: 200,
			headers: { "content-security-policy": "frame-ancestors 'none'" },
			body: "secret source code",
		};
	});
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "frame-ancestors",
	});
	expect(seen).toEqual(["HEAD", "GET"]);
});

test("the probe never returns any of the application's content", async () => {
	const upstream = await listen(() => ({
		status: 200,
		headers: { "content-type": "text/html" },
		body: "<h1>the student's page</h1>",
	}));
	const verdict = await probeEmbeddable(upstream, "http", PORTIKUS, PREVIEW_HOST);
	expect(verdict).toEqual({ embeddable: true });
	expect(JSON.stringify(verdict)).not.toContain("student");
});

test.each([400, 403, 404, 500, 503])(
	"a HEAD answered with %i is retried with GET",
	async (status) => {
		const seen: string[] = [];
		const upstream = await listen((method) => {
			seen.push(method);
			if (method === "HEAD") return { status, headers: {} as Record<string, string> };
			return {
				status: 200,
				headers: { "x-frame-options": "DENY" },
				body: "the student's page",
			};
		});
		await expect(
			probeEmbeddable(upstream, "http", PORTIKUS, PREVIEW_HOST),
		).resolves.toEqual({
			embeddable: false,
			reason: "x-frame-options",
		});
		expect(seen).toEqual(["HEAD", "GET"]);
	},
);

test("both attempts together take no longer than the probe budget", async () => {
	// The server answers HEAD with a 405 at once and then never answers the
	// GET, so a per-attempt budget would take twice as long as one budget.
	const slow = createServer((request, response) => {
		if (request.method === "HEAD") {
			response.writeHead(405);
			response.end();
			return;
		}
		// Never answered.
	});
	await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
	const { port } = slow.address() as AddressInfo;
	const started = Date.now();
	try {
		await expect(
			probeEmbeddable(`127.0.0.1:${port}`, "http", PORTIKUS, PREVIEW_HOST),
		).resolves.toEqual({
			embeddable: false,
			reason: "unreachable",
		});
	} finally {
		slow.closeAllConnections();
		await new Promise((resolve) => slow.close(resolve));
	}
	expect(Date.now() - started).toBeLessThan(5_000);
});

test("an application that cannot be reached is reported as unreachable", async () => {
	// Port 1 on loopback has nothing listening.
	await expect(
		probeEmbeddable("127.0.0.1:1", "http", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "unreachable",
	});
});

// ── A development server that refuses the preview host ──

const REFUSED_HOST = PREVIEW_HOST;

const VITE_BODY =
	`Blocked request. This host ("${REFUSED_HOST}") is not allowed.\n` +
	`To allow this host, add "${REFUSED_HOST}" to \`server.allowedHosts\` in ` +
	"vite.config.js.";

/** The start of Django 6.1's DEBUG page for a host not in ALLOWED_HOSTS (400). */
const DJANGO_BODY =
	'<!DOCTYPE html>\n<html lang="en">\n<head>\n' +
	'  <meta http-equiv="content-type" content="text/html; charset=utf-8">\n' +
	'  <meta name="color-scheme" content="light" />\n' +
	'  <meta name="robots" content="NONE,NOARCHIVE">\n' +
	"  <title>DisallowedHost\n          at /</title>\n  <style>\n";

/** The start of Rails 8.1's blocked-host page (403); the host itself is past 4 KB. */
const RAILS_BODY =
	'<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="utf-8" />\n' +
	'  <meta name="turbo-visit-control" content="reload">\n' +
	"  <title>Action Controller: Exception caught</title>\n  <style>\n";

test.each([
	[403, VITE_BODY, "vite"],
	[403, "Invalid Host header", "webpack-dev-server"],
	[403, "Invalid Host/Origin header", "webpack-dev-server"],
	// webpack-dev-server 4 (Vue CLI, Create React App) refuses with a 200.
	[200, "Invalid Host header", "webpack-dev-server"],
	[400, DJANGO_BODY, "django"],
	[403, RAILS_BODY, "rails"],
	// Each sentence counts only with the status its server refuses with.
	[400, VITE_BODY, null],
	[403, DJANGO_BODY, null],
	[400, RAILS_BODY, null],
	// A student's page that merely contains the words is not a refusal.
	[200, "<p>Fixing Invalid Host header errors in webpack</p>", null],
	// Django's page without DEBUG carries nothing to recognise.
	[400, "<h1>Bad Request (400)</h1>", null],
	// The message only counts when the server refused the request.
	[200, VITE_BODY, null],
	// An ordinary forbidden page is not a refused host.
	[403, "<h1>Forbidden</h1>", null],
	[403, "you may not read this file", null],
])("host refusal from %i %s", (status, body, server) => {
	expect(hostRefusalFrom(status, body)).toBe(server);
});

test("a dev server refusing the preview host is reported with the host", async () => {
	const hosts: string[] = [];
	const upstream = await listen((_method, _url, host) => {
		hosts.push(host);
		return { status: 403, headers: { "content-type": "text/html" }, body: VITE_BODY };
	});
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "host-refused",
		refusedHost: REFUSED_HOST,
		refusedServer: "vite",
	});
	// The application must have been asked as the preview host, or a server
	// that only refuses unknown hosts would have answered normally.
	expect(hosts).toEqual([REFUSED_HOST, REFUSED_HOST]);
});

test("webpack-dev-server 4's 200 refusal is read after its short HEAD answer", async () => {
	// Measured from Vue CLI 5 (webpack-dev-server 4.15): HEAD and GET both
	// answer 200 with the 19-byte sentence.
	const seen: string[] = [];
	const upstream = await listen((method) => {
		seen.push(method);
		return {
			status: 200,
			headers: { "content-type": "text/html; charset=utf-8", "content-length": "19" },
			body: method === "HEAD" ? undefined : "Invalid Host header",
		};
	});
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "host-refused",
		refusedHost: REFUSED_HOST,
		refusedServer: "webpack-dev-server",
	});
	expect(seen).toEqual(["HEAD", "GET"]);
});

test("an ordinary 200 page is asked only once, and its body is not read", async () => {
	const seen: string[] = [];
	const upstream = await listen((method) => {
		seen.push(method);
		return {
			status: 200,
			headers: { "content-type": "text/html" },
			body: "<h1>hi</h1>",
		};
	});
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST),
	).resolves.toEqual({ embeddable: true });
	expect(seen).toEqual(["HEAD"]);
});

test("Django refusing the preview host is recognised from its 400 page", async () => {
	const upstream = await listen(() => ({
		status: 400,
		headers: { "content-type": "text/html" },
		body: `${DJANGO_BODY}${"s".repeat(MAX_REFUSAL_BODY_BYTES * 4)}`,
	}));
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST),
	).resolves.toMatchObject({ reason: "host-refused", refusedServer: "django" });
});

test("Rails refusing the preview host is recognised from its 403 page", async () => {
	const upstream = await listen(() => ({
		status: 403,
		headers: { "content-type": "text/html; charset=utf-8" },
		body: `${RAILS_BODY}${"r".repeat(MAX_REFUSAL_BODY_BYTES * 2)}`,
	}));
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST),
	).resolves.toMatchObject({ reason: "host-refused", refusedServer: "rails" });
});

test("a plain 403 that is not about the host stays an ordinary verdict", async () => {
	const upstream = await listen(() => ({
		status: 403,
		headers: { "x-frame-options": "DENY" },
		body: "the student's secret page",
	}));
	const verdict = await probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST);
	expect(verdict).toEqual({ embeddable: false, reason: "x-frame-options" });
	expect(JSON.stringify(verdict)).not.toContain("secret");
});

test("only the first bytes of a refusing answer are read", async () => {
	const upstream = await listen(() => ({
		status: 403,
		headers: { "content-type": "text/html" },
		// The message sits past the cap, so it is not seen.
		body: `${"x".repeat(MAX_REFUSAL_BODY_BYTES + 100)}${VITE_BODY}`,
	}));
	const verdict = await probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST);
	expect(verdict.reason).not.toBe("host-refused");
});

test("a body past the cap is cut off and the connection dropped", async () => {
	// The application answers 403 and then streams for ever. The probe must
	// take the first few kilobytes, drop the socket and answer, rather than
	// reading the student's page into this process.
	let closed = false;
	let written = 0;
	const endless = createServer((request, response) => {
		if (request.method === "HEAD") {
			response.writeHead(405);
			response.end();
			return;
		}
		response.writeHead(403, { "content-type": "text/html" });
		response.on("close", () => {
			closed = true;
		});
		const pump = setInterval(() => {
			if (response.writableEnded || closed) {
				clearInterval(pump);
				return;
			}
			written += 1_024;
			response.write("y".repeat(1_024));
		}, 1);
		pump.unref?.();
	});
	await new Promise<void>((resolve) => endless.listen(0, "127.0.0.1", resolve));
	const { port } = endless.address() as AddressInfo;
	try {
		const verdict = await probeEmbeddable(
			`127.0.0.1:${port}`,
			"http",
			PORTIKUS,
			PREVIEW_HOST,
		);
		// Nothing in the stream refuses the host, so it is an ordinary verdict.
		expect(verdict).toEqual({ embeddable: true });
		// The socket goes a tick later, so give it one.
		for (let waited = 0; waited < 100 && !closed; waited += 1) {
			await new Promise((tick) => setTimeout(tick, 10));
		}
		expect(closed).toBe(true);
		// A probe that read to the end would still be running; this one stopped
		// not far past the cap.
		expect(written).toBeLessThan(MAX_REFUSAL_BODY_BYTES * 10);
	} finally {
		endless.closeAllConnections();
		await new Promise((resolve) => endless.close(resolve));
	}
});

test("a refusal that starts inside the cap is still recognised", async () => {
	const upstream = await listen(() => ({
		status: 403,
		headers: { "content-type": "text/html" },
		body: `${VITE_BODY}${"z".repeat(MAX_REFUSAL_BODY_BYTES * 4)}`,
	}));
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, REFUSED_HOST),
	).resolves.toMatchObject({ reason: "host-refused", refusedServer: "vite" });
});

test("a page that merely mentions server.allowedHosts is not a refusal", () => {
	// A tutorial, an error trace or the student's own notes may say the words.
	expect(
		hostRefusalFrom(403, "See `server.allowedHosts` in the Vite guide for more."),
	).toBe(null);
});

// ── Over HTTPS, as `vite --https` serves (ADR 0041) ──

function selfSigned(): { key: Buffer; cert: Buffer } {
	const dir = mkdtempSync(join(tmpdir(), "portikus-probe-tls-"));
	try {
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-days",
				"1",
				"-subj",
				"/CN=localhost",
				"-keyout",
				join(dir, "key.pem"),
				"-out",
				join(dir, "cert.pem"),
			],
			{ stdio: "ignore" },
		);
		return {
			key: readFileSync(join(dir, "key.pem")),
			cert: readFileSync(join(dir, "cert.pem")),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function listenTls(
	headers: Record<string, string>,
	seenHosts: string[] = [],
): Promise<string> {
	const tls = createHttpsServer(selfSigned(), (request, response) => {
		seenHosts.push(request.headers.host ?? "");
		response.writeHead(200, headers);
		response.end("");
	});
	server = tls;
	await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve));
	return `127.0.0.1:${(tls.address() as AddressInfo).port}`;
}

test("the probe reads framing headers over HTTPS with a self-signed certificate", async () => {
	const hosts: string[] = [];
	const upstream = await listenTls({ "x-frame-options": "DENY" }, hosts);
	await expect(
		probeEmbeddable(upstream, "https", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({ embeddable: false, reason: "x-frame-options" });
	expect(hosts).toEqual([PREVIEW_HOST]);
});

test("an HTTPS application that allows framing is embeddable", async () => {
	const upstream = await listenTls({});
	await expect(
		probeEmbeddable(upstream, "https", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({ embeddable: true });
});

test("plain HTTP to an HTTPS listener counts as unreachable", async () => {
	const upstream = await listenTls({});
	await expect(
		probeEmbeddable(upstream, "http", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "unreachable",
	});
});

test("HTTPS to a plain HTTP listener counts as unreachable", async () => {
	const upstream = await listen(() => ({ status: 200, headers: {} }));
	await expect(
		probeEmbeddable(upstream, "https", PORTIKUS, PREVIEW_HOST),
	).resolves.toEqual({
		embeddable: false,
		reason: "unreachable",
	});
});
