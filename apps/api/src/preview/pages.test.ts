import { describe, expect, test } from "vitest";
import {
	inactiveServicePage,
	missLimitPage,
	noCookiePage,
	refusedPage,
	signInPage,
	stoppedWorkspacePage,
	tooManyRequestsPage,
	tooManyStreamsPage,
} from "./pages.js";

describe("preview refusal pages", () => {
	test("the network miss limit says what happened and what to do", () => {
		expect(missLimitPage()).toContain(
			"Too many preview requests came from your network just now. Wait a minute, then reload this preview.",
		);
	});

	test("one preview session's request cap keeps its own wording", () => {
		expect(tooManyRequestsPage()).toContain("This preview made too many requests");
		expect(tooManyRequestsPage()).not.toContain("your network");
	});

	test("a request with no preview cookie is told to sign in and pointed at the API guide", () => {
		const html = noCookiePage("https://portikus.example.edu/");
		expect(html).toContain("<title>Preview needs a Portikus sign-in</title>");
		expect(html).toContain("needs you to be signed in to Portikus");
		expect(html).toContain(
			'href="https://portikus.example.edu/help#student-preview-api"',
		);
		expect(html).toContain("Testing an API from a preview");
		expect(html).not.toContain("session has ended");
	});

	test("an ended preview session keeps its own wording and no guide link", () => {
		const html = signInPage();
		expect(html).toContain("<title>Preview session ended</title>");
		expect(html).toContain("This preview session has ended.");
		expect(html).not.toContain("/help#");
	});
});

describe("every preview page", () => {
	test.each([
		["inactive service", inactiveServicePage(5173)],
		["stopped workspace", stoppedWorkspacePage()],
		["ended session", signInPage()],
		["no cookie", noCookiePage("https://portikus.example.edu/")],
		["refused", refusedPage()],
		["too many connections", tooManyStreamsPage()],
	])("the %s page puts its heading and text in one main landmark", (_name, html) => {
		expect(html.match(/<main>/g)).toHaveLength(1);
		expect(html).toMatch(/<body><main><h1>[^<]+<\/h1><p>.*<\/main><\/body>/);
	});
});

describe("the too-many-connections page", () => {
	test("says what happened and what to do, and carries nothing from the request", () => {
		const html = tooManyStreamsPage();
		expect(html).toContain("<title>Too many open connections</title>");
		expect(html).toContain(
			"This preview has too many open connections. Close some tabs or stop what is holding them open, then reload.",
		);
		// The page takes no input, so no request text can reach it.
		expect(tooManyStreamsPage.length).toBe(0);
		expect(html).not.toMatch(/<script|<a /);
	});
});
