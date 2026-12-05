import { expect, test } from "vitest";
import {
	canOpenInNewTab,
	fileRouteFor,
	localPreviewTarget,
	markdownLinkTarget,
	previewRouteFor,
	urlLinkDecision,
	wrappedUrlsOnRow,
} from "./links";
import { decodeTerminalFrame } from "./terminal/terminalFrames";

const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";

test("a localhost URL with a port becomes the preview route", () => {
	expect(previewRouteFor("http://localhost:3000", WORKSPACE, PROJECT)).toEqual({
		kind: "preview",
		to: "/workspaces/$id/projects/$projectId/preview/$port",
		params: { id: WORKSPACE, projectId: PROJECT, port: "3000" },
	});
});

test("a 127.0.0.1 URL with a port becomes the preview route", () => {
	expect(previewRouteFor("http://127.0.0.1:8000/todos", WORKSPACE, PROJECT)).toEqual({
		kind: "preview",
		to: "/workspaces/$id/projects/$projectId/preview/$port",
		params: { id: WORKSPACE, projectId: PROJECT, port: "8000" },
	});
});

test("an IPv6 loopback URL becomes the preview route", () => {
	expect(previewRouteFor("http://[::1]:5173/", WORKSPACE, PROJECT)).toEqual({
		kind: "preview",
		to: "/workspaces/$id/projects/$projectId/preview/$port",
		params: { id: WORKSPACE, projectId: PROJECT, port: "5173" },
	});
});

// The port policy lives only in the API (SPEC.md §14.7), so a low or reserved
// port still opens the Preview tab, which shows the API's refusal.
test.each([
	["http with no port means 80", "http://localhost/", 80],
	["https with no port means 443", "https://127.0.0.1/app", 443],
	["a reserved port", "http://localhost:22/", 22],
])("%s opens the preview route", (_name, url, port) => {
	expect(localPreviewTarget(url)).toEqual({ port });
	expect(previewRouteFor(url, WORKSPACE, PROJECT)).toEqual({
		kind: "preview",
		to: "/workspaces/$id/projects/$projectId/preview/$port",
		params: { id: WORKSPACE, projectId: PROJECT, port: String(port) },
	});
});

test.each([
	["a non-local host", "https://example.invalid:3000"],
	["a suffix trick", "http://localhost.evil.example:3000/"],
	["a subdomain of localhost", "http://app.localhost:3000/"],
	["user-info syntax", "http://localhost@evil.example:3000/"],
	["a user name and password", "http://localhost:3000@evil.example/"],
	["a look-alike host", "http://127.0.0.1.evil.example:3000/"],
	["another loopback address", "http://127.0.0.2:3000/"],
	["an IPv4-mapped loopback", "http://[::ffff:127.0.0.1]:3000/"],
	["a non-http scheme", "file:///etc/passwd"],
	["a javascript scheme", "javascript:alert(1)"],
	["a data URL", "data:text/html,<script>1</script>"],
	["a websocket scheme", "ws://localhost:3000/"],
	["text that is not a URL", "not a url"],
	["an empty string", ""],
])("%s is not a preview target", (_name, url) => {
	expect(localPreviewTarget(url)).toBeNull();
	expect(previewRouteFor(url, WORKSPACE, PROJECT)).toBeNull();
});

// The URL parser normalises `127.1` to `127.0.0.1` before the host is
// compared, and that is the same loopback interface inside the workspace.
test("a short loopback form is the same loopback host", () => {
	expect(localPreviewTarget("http://127.1:3000/")).toEqual({
		port: 3000,
	});
});

test("host matching ignores case", () => {
	expect(localPreviewTarget("http://LocalHost:3000/")).toEqual({
		port: 3000,
	});
});

test("an ordinary remote URL may open in a new tab", () => {
	expect(canOpenInNewTab("https://example.invalid/docs")).toBe(true);
	expect(canOpenInNewTab("http://docs.example.invalid:8080/x")).toBe(true);
});

test.each([
	["localhost", "http://localhost/"],
	["localhost with a port", "http://localhost:3000/"],
	["127.0.0.1", "http://127.0.0.1:9000/"],
	["IPv6 loopback", "http://[::1]:9000/"],
	["the unspecified address", "http://0.0.0.0:9000/"],
	["a .localhost subdomain", "http://app.localhost/"],
	["an uppercase local host", "http://LOCALHOST/"],
	["a file URL", "file:///etc/passwd"],
	["a javascript URL", "javascript:alert(1)"],
	["text that is not a URL", "not a url"],
])("%s never opens in a new tab", (_name, url) => {
	expect(canOpenInNewTab(url)).toBe(false);
});

test("a relative path and line becomes the file route", () => {
	expect(fileRouteFor("src/auth.ts:73", WORKSPACE, PROJECT)).toEqual({
		kind: "file",
		to: "/workspaces/$id/projects/$projectId/files",
		params: { id: WORKSPACE, projectId: PROJECT },
		search: { path: "src/auth.ts", line: 73 },
	});
});

test.each([
	["a path that climbs out of the workspace", "../etc/passwd:1"],
	["an absolute path", "/etc/passwd:1"],
	["text with no line number", "src/auth.ts"],
])("%s is not a file route", (_name, match) => {
	expect(fileRouteFor(match, WORKSPACE, PROJECT)).toBeNull();
});

test("terminal frames decode by kind", () => {
	const bytes = new Uint8Array([104, 105]);
	expect(decodeTerminalFrame(bytes.buffer)).toEqual({ kind: "output", bytes });
	expect(decodeTerminalFrame('{"type":"exit"}')).toEqual({ kind: "exit" });
	expect(decodeTerminalFrame('{"type":"error","code":"agent_unavailable"}')).toEqual({
		kind: "error",
		code: "agent_unavailable",
	});
	expect(decodeTerminalFrame("not json")).toEqual({ kind: "ignored" });
});

/**
 * A fake terminal buffer: rows of exactly `cols` cells, with trailing blanks
 * removed the way xterm.js removes them.
 */
function paneOf(text: string, cols: number): (y: number) => string | null {
	const rows: string[] = [];
	for (let at = 0; at < text.length; at += cols) {
		rows.push(text.slice(at, at + cols).replace(/ +$/, ""));
	}
	return (y) => rows[y - 1] ?? null;
}

const LONG_URL = `https://accounts.example.com/oauth/authorize?client_id=${"a".repeat(80)}&state=${"b".repeat(60)}&redirect_uri=http%3A%2F%2Flocalhost%3A1455`;

test("a URL wrapped over four rows is one link on each of its rows", () => {
	expect(LONG_URL.length).toBeGreaterThan(200);
	const rows = Math.ceil(LONG_URL.length / 80);
	const row = paneOf(LONG_URL, 80);
	const first = wrappedUrlsOnRow(1, row, 80);
	expect(first).toHaveLength(1);
	expect(first[0]?.text).toBe(LONG_URL);
	expect(first[0]?.range.start).toEqual({ x: 1, y: 1 });
	expect(first[0]?.range.end).toEqual({
		x: LONG_URL.length - (rows - 1) * 80,
		y: rows,
	});
	// Hovering any other row of the URL finds the same whole link.
	for (let y = 2; y <= rows; y += 1) {
		expect(wrappedUrlsOnRow(y, row, 80)).toEqual(first);
	}
});

test("a URL that starts part way along a wrapped line keeps its start cell", () => {
	const row = paneOf(`Open this: ${LONG_URL}`, 80);
	const link = wrappedUrlsOnRow(2, row, 80)[0];
	expect(link?.text).toBe(LONG_URL);
	expect(link?.range.start).toEqual({ x: 12, y: 1 });
});

test("a URL that fits on one row is left to the web-links addon", () => {
	const row = paneOf("visit http://localhost:3000 now", 80);
	expect(wrappedUrlsOnRow(1, row, 80)).toEqual([]);
});

test("a full-width row that is not followed by more text yields nothing", () => {
	const row = paneOf("x".repeat(80), 80);
	expect(wrappedUrlsOnRow(1, row, 80)).toEqual([]);
});

test("a full stop after a wrapped URL is not part of it", () => {
	const row = paneOf(`${LONG_URL}.`, 80);
	expect(wrappedUrlsOnRow(1, row, 80)[0]?.text).toBe(LONG_URL);
});

test.each([
	["a username", "https://github.com@evil.example/login"],
	["a username and password", "https://user:pass@evil.example/login"],
	["an empty password", "https://user:@evil.example/"],
])("a URL carrying %s does not open in a new tab", (_name, url) => {
	expect(canOpenInNewTab(url)).toBe(false);
});

test.each([
	["another loopback address", "http://127.0.0.2:8080/"],
	["a short loopback form", "http://127.1/"],
	["an IPv4-mapped loopback", "http://[::ffff:127.0.0.1]/"],
	["a 10/8 private address", "http://10.0.0.5:8443/"],
	["a 172.16/12 private address", "http://172.20.1.1/"],
	["a 192.168/16 private address", "http://192.168.1.1/"],
	["a link-local address", "http://169.254.169.254/latest/meta-data/"],
	["a carrier-grade NAT address", "http://100.64.0.1/"],
	["the top of the carrier-grade NAT range", "http://100.127.255.255/"],
	["a unique local IPv6 address", "http://[fd00::1]/"],
	["an IPv6 link-local address", "http://[fe80::1]/"],
])("%s does not open in a new tab", (_name, url) => {
	expect(canOpenInNewTab(url)).toBe(false);
});

test.each([
	["a public host", "https://example.invalid/docs"],
	["a public IPv4 address", "http://93.184.216.34/"],
	["a host that only starts like a private range", "https://172.32.0.1/"],
	["an address just below carrier-grade NAT", "http://100.63.255.255/"],
	["an address just above carrier-grade NAT", "http://100.128.0.1/"],
	["a public IPv6 address", "http://[2001:db8::1]/"],
])("%s still opens in a new tab", (_name, url) => {
	expect(canOpenInNewTab(url)).toBe(true);
});

const APP = "https://portikus.example.edu";
const workspace = {
	surface: "workspace-terminal",
	workspaceId: WORKSPACE,
	projectId: PROJECT,
} as const;
const PREVIEW_3000 = {
	kind: "route",
	link: {
		kind: "preview",
		to: "/workspaces/$id/projects/$projectId/preview/$port",
		params: { id: WORKSPACE, projectId: PROJECT, port: "3000" },
	},
};

test.each([
	["loopback goes to the preview route", "http://localhost:3000/x", PREVIEW_3000],
	[
		"a public URL opens a new tab",
		"https://example.invalid/docs",
		{ kind: "new-tab", url: "https://example.invalid/docs" },
	],
	["the Portikus origin does nothing", `${APP}/admin/users`, null],
	[
		"the Portikus host on another scheme does nothing",
		"http://portikus.example.edu/x",
		null,
	],
	[
		"the Portikus host on another port does nothing",
		"https://PORTIKUS.example.edu:8443/x",
		null,
	],
	["a private address does nothing", "http://192.168.1.5/", null],
	["a URL with a user name does nothing", "https://github.com@evil.example/", null],
	["another scheme does nothing", "ftp://example.invalid/", null],
	["text that is not a URL does nothing", "not a url", null],
])("workspace terminal: %s", (_name, url, expected) => {
	expect(urlLinkDecision(url, workspace, APP)).toEqual(expected);
});

test.each([
	[
		"a public URL opens a new tab",
		"https://example.invalid/docs",
		{ kind: "new-tab", url: "https://example.invalid/docs" },
	],
	["loopback does nothing", "http://localhost:3000/x", null],
	["the Portikus origin does nothing", `${APP}/admin`, null],
	["a private address does nothing", "http://10.0.0.4/", null],
	["a URL with a password does nothing", "https://a:b@example.invalid/", null],
])("root shell: %s", (_name, url, expected) => {
	expect(urlLinkDecision(url, { surface: "root-shell" }, APP)).toEqual(expected);
});

test.each(["https://example.invalid/docs", "http://localhost:3000/x", `${APP}/admin`])(
	"check output never activates %s",
	(url) => {
		expect(urlLinkDecision(url, { surface: "check-output" }, APP)).toBeNull();
	},
);

test("the same destination gets the same decision however the link was found", () => {
	// Detected text and OSC 8 both reach the policy as a plain string.
	const url = "https://example.invalid/a?b=c#d";
	expect(urlLinkDecision(url, workspace, APP)).toEqual(
		urlLinkDecision(url, workspace, APP),
	);
});

test("canOpenInNewTab refuses the app's own host when it is given the app origin", () => {
	expect(canOpenInNewTab(`${APP}/x`, APP)).toBe(false);
	expect(canOpenInNewTab(`${APP}/x`)).toBe(true);
});

test.each([
	["a fragment stays in the page", "#section", { kind: "fragment", href: "#section" }],
	[
		"a relative path is a project link",
		"docs/a.md",
		{ kind: "project", href: "docs/a.md" },
	],
	[
		"a rooted path is a project link",
		"/docs/a.md",
		{ kind: "project", href: "/docs/a.md" },
	],
	[
		"a parent path is a project link",
		"../a.md#x",
		{ kind: "project", href: "../a.md#x" },
	],
	[
		"an https URL is external",
		"https://example.invalid/a",
		{ kind: "external", href: "https://example.invalid/a" },
	],
	[
		"an http URL is external",
		"HTTP://Example.invalid/a",
		{ kind: "external", href: "http://example.invalid/a" },
	],
	[
		"a protocol-relative URL is external",
		"//example.invalid/a",
		{ kind: "external", href: "https://example.invalid/a" },
	],
	[
		"a backslash pair is protocol-relative too",
		"/\\example.invalid/a",
		{ kind: "external", href: "https://example.invalid/a" },
	],
	["mailto is text", "mailto:a@example.invalid", { kind: "text" }],
	["irc is text", "irc://irc.example.invalid/room", { kind: "text" }],
	["javascript is text", "javascript:alert(1)", { kind: "text" }],
	["a tab-split javascript scheme is text", "java\tscript:alert(1)", { kind: "text" }],
	["data is text", "data:text/html,x", { kind: "text" }],
	["an empty address is text", "", { kind: "text" }],
	["no address is text", undefined, { kind: "text" }],
])("markdown link: %s", (_name, href, expected) => {
	expect(markdownLinkTarget(href)).toEqual(expected);
});
