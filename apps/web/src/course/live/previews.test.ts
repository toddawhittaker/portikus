import { PreviewGrantRequest } from "@portikus/contracts";
import { afterEach, expect, test, vi } from "vitest";
import { LAST_PREVIEWED_KEY, requestGrant } from "../../preview/grants.js";
import { json, stubFetch } from "../../test-utils.js";
import { LiveListening, openLivePreview } from "./previews.js";

const REF = { courseId: "c1", sessionId: "s1" };
const BOOTSTRAP =
	"https://ws-1234abcd-5173.preview.example.edu/__portikus/bootstrap?t=x";

/** The same grant through the clearing host's page, naming the destination. */
const CLEAR =
	"https://clear.preview.example.edu/__portikus/clear-cookies?h=ws-1234abcd-5173.preview.example.edu&t=x";

/** Where the clearing host sends a helper on the way to `origin`. */
function clearFor(origin: string, ticket = "tk"): string {
	const { hostname, port } = new URL(origin);
	const suffix = hostname.slice(hostname.indexOf(".") + 1);
	return `https://clear.${suffix}${port ? `:${port}` : ""}/__portikus/clear-cookies?h=${hostname}&t=${ticket}`;
}

afterEach(() => {
	vi.unstubAllGlobals();
	localStorage.clear();
});

function grantAnswer(status: number) {
	return stubFetch(() =>
		status === 200
			? json(200, {
					previewOrigin: "https://ws-1234abcd-5173.preview.example.edu",
					bootstrapUrl: BOOTSTRAP,
					expiresAt: "2026-10-12T10:00:00.000Z",
				})
			: json(status, { code: "VALIDATION_FAILED", message: "invalid grant request" }),
	);
}

test("opening a preview asks for a top-level grant the API accepts and loads it in the tab", async () => {
	const fetch = grantAnswer(200);
	const tab = { opener: {} as unknown, location: { replace: vi.fn() }, close: vi.fn() };
	const open = vi.fn(() => tab);
	vi.stubGlobal("open", open);

	expect(await openLivePreview(REF, 5173)).toBe(true);

	const [url, init] = fetch.mock.calls[0] ?? [];
	expect(url).toBe("/courses/c1/live-help/s1/preview-grants");
	const body = JSON.parse(String(init?.body));
	expect(body).toEqual({ port: 5173, presentation: "top-level" });
	expect(PreviewGrantRequest.safeParse(body).success).toBe(true);
	// The tab is opened inside the click, cut from this page, then pointed at the grant.
	expect(open).toHaveBeenCalledWith("about:blank", "_blank");
	expect(tab.opener).toBeNull();
	expect(tab.location.replace).toHaveBeenCalledWith(CLEAR);
});

test("a refused grant closes the blank tab and reports failure", async () => {
	grantAnswer(400);
	const tab = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() };
	vi.stubGlobal(
		"open",
		vi.fn(() => tab),
	);
	expect(await openLivePreview(REF, 5173)).toBe(false);
	expect(tab.close).toHaveBeenCalled();
	expect(tab.location.replace).not.toHaveBeenCalled();
});

test("a grant naming an untrusted address opens nothing and closes the blank tab", async () => {
	stubFetch(() =>
		json(200, {
			previewOrigin: "https://ws-1234abcd-5173.preview.example.edu",
			bootstrapUrl: "https://elsewhere.example/__portikus/bootstrap?t=x",
			expiresAt: "2026-10-12T10:00:00.000Z",
		}),
	);
	const tab = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() };
	const open = vi.fn(() => tab);
	vi.stubGlobal("open", open);
	expect(await openLivePreview(REF, 5173)).toBe(false);
	expect(tab.location.replace).not.toHaveBeenCalled();
	expect(tab.close).toHaveBeenCalled();
	expect(open).toHaveBeenCalledTimes(1);
});

test("a listener with only a port parses", () => {
	const bare = LiveListening.parse({ port: 8000 });
	expect(bare).toEqual({ port: 8000, system: false });
});

/** Open a preview of `origin` and return where the tab was sent. */
async function openedAt(origin: string, port = 5173): Promise<string> {
	stubFetch(() =>
		json(200, {
			previewOrigin: origin,
			bootstrapUrl: `${origin}/__portikus/bootstrap?t=tk`,
			expiresAt: "2026-10-12T10:00:00.000Z",
		}),
	);
	const tab = { opener: {}, location: { replace: vi.fn() }, close: vi.fn() };
	vi.stubGlobal(
		"open",
		vi.fn(() => tab),
	);
	expect(await openLivePreview(REF, port)).toBe(true);
	return String(tab.location.replace.mock.calls[0]?.[0]);
}

const ADA = "https://ws-ada00001-5173.preview.example.edu";
const ADA_API = "https://ws-ada00001-8000.preview.example.edu";
const BEN = "https://ws-ben00002-5173.preview.example.edu";

test("a helper's first preview in this browser clears preview cookies first", async () => {
	expect(await openedAt(ADA)).toBe(clearFor(ADA));
	expect(localStorage.getItem(LAST_PREVIEWED_KEY)).toBe("ws-ada00001");
});

test("another port of the same student's workspace goes straight to the bootstrap", async () => {
	await openedAt(ADA);
	expect(await openedAt(ADA_API, 8000)).toBe(`${ADA_API}/__portikus/bootstrap?t=tk`);
	expect(await openedAt(ADA)).toBe(`${ADA}/__portikus/bootstrap?t=tk`);
});

test("switching to a different student clears on the destination host, every time", async () => {
	await openedAt(ADA);
	expect(await openedAt(BEN)).toBe(clearFor(BEN));
	expect(await openedAt(ADA)).toBe(clearFor(ADA));
});

test("a browser that will not store anything clears on every open", async () => {
	vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
		throw new Error("blocked");
	});
	try {
		expect(await openedAt(ADA)).toBe(clearFor(ADA));
		expect(await openedAt(ADA)).toBe(clearFor(ADA));
	} finally {
		vi.restoreAllMocks();
	}
});

test("the clearing host keeps the public port, and the destination host carries none", async () => {
	const origin = "https://ws-ada00001-5173.preview.example.edu:8443";
	expect(await openedAt(origin)).toBe(
		"https://clear.preview.example.edu:8443/__portikus/clear-cookies?h=ws-ada00001-5173.preview.example.edu&t=tk",
	);
});

test("a helper's own preview in between counts as a switch back to the student", async () => {
	await openedAt(ADA);
	// The helper's own preview, opened from their own workspace.
	const own = "https://ws-helper01-3000.preview.example.edu";
	stubFetch(() =>
		json(201, {
			previewOrigin: own,
			bootstrapUrl: `${own}/__portikus/bootstrap?t=mine`,
			expiresAt: "2026-10-12T10:00:00.000Z",
		}),
	);
	await requestGrant("helper-workspace", 3000, "top-level");
	expect(localStorage.getItem(LAST_PREVIEWED_KEY)).toBe("ws-helper01");
	expect(await openedAt(ADA)).toBe(clearFor(ADA));
});
