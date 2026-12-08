/**
 * Where a preview grant may send the browser (SPEC.md §24.3,
 * BROWSER-HANDLING.md §9.1), and how an embedded grant is spent without the
 * ticket ever reaching the frame (BROWSER-HANDLING.md §16.4).
 */
import { afterEach, expect, test, vi } from "vitest";
import { json, stubFetch } from "../test-utils.js";
import {
	bootstrapEmbedded,
	checkedGrant,
	LAST_PREVIEWED_KEY,
	openPreviewInNewTab,
	requestGrant,
	UNTRUSTED_PREVIEW_TEXT,
} from "./grants.js";

const ORIGIN = "https://alice-5173.preview.portikus.example.edu";
const GOOD = {
	previewOrigin: ORIGIN,
	bootstrapUrl: `${ORIGIN}/__portikus/bootstrap?t=abc`,
	expiresAt: "2026-01-01T00:00:30.000Z",
};

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	localStorage.clear();
});

test("a grant on its own preview origin passes unchanged", () => {
	expect(checkedGrant(GOOD)).toBe(GOOD);
});

test.each([
	[
		"a plain http preview origin",
		{
			previewOrigin: "http://alice-5173.preview.portikus.example.edu",
			bootstrapUrl:
				"http://alice-5173.preview.portikus.example.edu/__portikus/bootstrap?t=abc",
		},
	],
	["a preview origin with a path", { previewOrigin: `${ORIGIN}/app` }],
	["a preview origin with a trailing slash", { previewOrigin: `${ORIGIN}/` }],
	[
		"this page's own host as the preview",
		{
			previewOrigin: `https://${window.location.hostname}`,
			bootstrapUrl: `https://${window.location.hostname}/__portikus/bootstrap?t=abc`,
		},
	],
	[
		"this page's host on another port",
		{
			previewOrigin: `https://${window.location.hostname}:8443`,
			bootstrapUrl: `https://${window.location.hostname}:8443/__portikus/bootstrap?t=abc`,
		},
	],
	[
		"a bootstrap on another origin",
		{
			bootstrapUrl:
				"https://bob-5173.preview.portikus.example.edu/__portikus/bootstrap?t=abc",
		},
	],
	[
		"a bootstrap with userinfo",
		{
			bootstrapUrl:
				"https://me:pw@alice-5173.preview.portikus.example.edu/__portikus/bootstrap?t=abc",
		},
	],
	["a bootstrap on another path", { bootstrapUrl: `${ORIGIN}/__portikus/reset?t=abc` }],
	[
		"a bootstrap with another parameter",
		{ bootstrapUrl: `${ORIGIN}/__portikus/bootstrap?t=abc&next=/x` },
	],
	["a bootstrap with no ticket", { bootstrapUrl: `${ORIGIN}/__portikus/bootstrap?t=` }],
	[
		"a bootstrap with a fragment",
		{ bootstrapUrl: `${ORIGIN}/__portikus/bootstrap?t=abc#x` },
	],
	["a script address", { bootstrapUrl: "javascript:alert(1)" }],
	["an address that does not parse", { previewOrigin: "not a url" }],
])("%s is refused", (_name, change) => {
	expect(() => checkedGrant({ ...GOOD, ...change })).toThrow(UNTRUSTED_PREVIEW_TEXT);
});

test("a grant request refuses an untrusted answer", async () => {
	stubFetch(() => json(201, { ...GOOD, bootstrapUrl: "https://evil.example/x?t=1" }));
	await expect(requestGrant("w1", 5173, "embedded")).rejects.toThrow(
		UNTRUSTED_PREVIEW_TEXT,
	);
});

test("an embedded grant is spent by this page's fetch, then framed without its ticket", async () => {
	const fetch = stubFetch(() => new Response(null, { status: 200 }));
	const frame = await bootstrapEmbedded(GOOD);

	expect(fetch).toHaveBeenCalledTimes(1);
	const [url, init] = fetch.mock.calls[0] ?? [];
	const bootstrap = new URL(String(url));
	expect(bootstrap.origin + bootstrap.pathname).toBe(`${ORIGIN}/__portikus/bootstrap`);
	expect(bootstrap.searchParams.get("t")).toBe("abc");
	expect(init).toEqual({ mode: "no-cors", credentials: "include", cache: "no-store" });

	// The frame address carries the same code and nothing of the ticket.
	const code = bootstrap.searchParams.get("b") ?? "";
	expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
	expect(frame).toBe(`${ORIGIN}/__portikus/frame/?b=${code}`);
	expect(frame).not.toContain("t=");
	// The random code may spell "abc" by chance, so look for the ticket outside it.
	expect(frame.replace(code, "")).not.toContain("abc");
});

test("every embedded bootstrap gets a code of its own", async () => {
	stubFetch(() => new Response(null, { status: 200 }));
	const first = await bootstrapEmbedded(GOOD);
	const second = await bootstrapEmbedded(GOOD);
	expect(first).not.toBe(second);
});

test("an untrusted tab grant opens nothing and closes the blank tab", async () => {
	const fetch = stubFetch(() =>
		json(201, {
			...GOOD,
			bootstrapUrl: "https://evil.example/__portikus/bootstrap?t=1",
		}),
	);
	const tab = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() };
	const open = vi.fn(() => tab);
	vi.stubGlobal("open", open);

	expect(await openPreviewInNewTab("w1", 5173)).toBe(false);
	expect(tab.location.replace).not.toHaveBeenCalled();
	expect(tab.close).toHaveBeenCalled();
	expect(open).toHaveBeenCalledTimes(1);
	// Only the grant request was made.
	expect(fetch).toHaveBeenCalledTimes(1);
});

// A helper's own preview counts as a switch to the next student's
// (SPEC.md §24.3, BROWSER-HANDLING.md §7.4).

test("opening one's own preview in a tab records one's own workspace and goes straight to the bootstrap", async () => {
	localStorage.setItem(LAST_PREVIEWED_KEY, "someone-else");
	stubFetch(() => json(201, GOOD));
	const tab = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() };
	vi.stubGlobal(
		"open",
		vi.fn(() => tab),
	);
	expect(await openPreviewInNewTab("w1", 5173)).toBe(true);
	expect(tab.location.replace).toHaveBeenCalledWith(GOOD.bootstrapUrl);
	expect(localStorage.getItem(LAST_PREVIEWED_KEY)).toBe("alice");
});

test("every own grant records one's own workspace, embedded ones included", async () => {
	stubFetch(() => json(201, GOOD));
	await requestGrant("w1", 5173, "embedded");
	expect(localStorage.getItem(LAST_PREVIEWED_KEY)).toBe("alice");
});

test("an untrusted grant records nothing", async () => {
	stubFetch(() => json(201, { ...GOOD, bootstrapUrl: "https://evil.example/x?t=1" }));
	await expect(requestGrant("w1", 5173, "top-level")).rejects.toThrow();
	expect(localStorage.getItem(LAST_PREVIEWED_KEY)).toBeNull();
});

test("a store that refuses writes does not stop one's own preview", async () => {
	vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
		throw new Error("blocked");
	});
	stubFetch(() => json(201, GOOD));
	expect((await requestGrant("w1", 5173, "top-level")).bootstrapUrl).toBe(
		GOOD.bootstrapUrl,
	);
});
