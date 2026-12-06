import { describe, expect, test } from "vitest";
import {
	handlePresentation,
	linkPresentation,
	pickerPage,
	registrationGonePage,
	returnPage,
} from "./deep-link.js";
import type { StarterProblem } from "./starter.js";

/** The Deep Linking picker ties its error to the field it names (SPEC.md §25.8). */

const TEMPLATES = [{ name: "Starter", url: "https://example.com/starter.git" }];
const VALUES = { choice: "repository", repositoryUrl: "", projectName: "" };

function page(problem: StarterProblem | null): string {
	return pickerPage("handle-1", TEMPLATES, VALUES, problem);
}

/** The opening tag of the element whose start matches `start`. */
function tag(html: string, start: string): string {
	const at = html.indexOf(start);
	if (at < 0) throw new Error(`no ${start}`);
	return html.slice(at, html.indexOf(">", at) + 1);
}

const repository = (html: string) => tag(html, '<input type="url" id="repository"');
const project = (html: string) => tag(html, '<input type="text" id="project"');
const fieldset = (html: string) => tag(html, "<fieldset");

describe("the Deep Linking picker", () => {
	test("with no error, nothing is invalid and the title is plain", () => {
		const html = page(null);
		expect(html).toContain("<title>Choose what this link opens - Portikus</title>");
		expect(html).not.toContain("picker-error");
		expect(html).not.toContain("aria-invalid");
		expect(repository(html)).toContain('aria-describedby="repository-hint"');
		expect(project(html)).toContain('aria-describedby="project-hint"');
	});

	test.each<[StarterProblem, (html: string) => string]>([
		["repository", repository],
		["name", project],
		["source", fieldset],
		["template", fieldset],
	])(
		"a %s error marks only its field invalid and points it at the error",
		(problem, named) => {
			const html = page(problem);
			expect(html).toContain('<p class="error" id="picker-error">');
			expect(html).toContain(
				"<title>Error: Choose what this link opens - Portikus</title>",
			);
			const field = named(html);
			expect(field).toContain('aria-invalid="true"');
			expect(field).toMatch(/aria-describedby="picker-error\b/);
			expect(html.match(/aria-invalid="true"/g)).toHaveLength(1);
		},
	);

	test("the 'Start from' fieldset is a radio group, where aria-invalid is allowed", () => {
		expect(fieldset(page("source"))).toContain('role="radiogroup"');
	});

	test("an invalid field keeps its hint as well as the error", () => {
		expect(repository(page("repository"))).toContain(
			'aria-describedby="picker-error repository-hint"',
		);
		expect(project(page("name"))).toContain(
			'aria-describedby="picker-error project-hint"',
		);
	});
});

describe("the return page", () => {
	test("wraps a long unbroken project name rather than overflowing", () => {
		const html = returnPage("https://lms.example.edu/return", "jwt", "A".repeat(200));
		expect(html).toMatch(/p \{[^}]*overflow-wrap: anywhere;/);
		expect(html).toContain("<title>Link ready - Portikus</title>");
	});
});

describe("a link's presentation (Deep Linking 2.0)", () => {
	test.each([
		[["iframe", "window", "popup"], "window"],
		[["embed", "iframe"], "iframe"],
		[["frame", "popup", "overlay", "none", "embed"], null],
	] as const)("from %j asks for %s", (targets, expected) => {
		expect(linkPresentation(targets)).toBe(expected);
	});

	test("is read back from the handle's prefix, and anything else is the default", () => {
		expect(handlePresentation("window.abc")).toBe("window");
		expect(handlePresentation("iframe.abc")).toBe("iframe");
		expect(handlePresentation("default.abc")).toBeNull();
		expect(handlePresentation("toString.abc")).toBeNull();
		expect(handlePresentation("made-up")).toBeNull();
	});
});

describe("the registration-gone page", () => {
	test("is an error page with no form to sign anything", () => {
		const html = registrationGonePage();
		expect(html).toContain("This link can no longer be added");
		expect(html).toMatch(/<title>Error: /);
		expect(html).not.toContain("<form");
	});
});
