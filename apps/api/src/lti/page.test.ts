import { describe, expect, test } from "vitest";
import { ltiCsp, ltiPageShell } from "./page.js";

describe("the LTI page policy and shell (SPEC.md section 24.13)", () => {
	test("the policy allows no script and names who may frame and where a form posts", () => {
		expect(ltiCsp({ formAction: "'self'", frameAncestors: "*" })).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors *",
		);
		expect(
			ltiCsp({ formAction: "https://lms.example", frameAncestors: "'none'" }),
		).toBe(
			"default-src 'none'; style-src 'unsafe-inline'; form-action https://lms.example; base-uri 'none'; frame-ancestors 'none'",
		);
	});

	test("the shell escapes the heading, has no script, and puts an error first in the title", () => {
		const html = ltiPageShell({
			heading: "<b>Hi</b>",
			content: "<p>x</p>\n",
			css: "p { margin: 0; }",
			error: true,
		});
		expect(html).toContain("<title>Error: &lt;b&gt;Hi&lt;/b&gt; - Portikus</title>");
		expect(html).toContain("<h1>&lt;b&gt;Hi&lt;/b&gt;</h1>\n<p>x</p>\n</main>");
		expect(html).toContain("p { margin: 0; }");
		expect(html).not.toMatch(/<script/i);
		expect(html).not.toContain("--danger");
	});

	test("the danger colour is added to both themes only when asked", () => {
		const html = ltiPageShell({ heading: "H", content: "", css: "", danger: true });
		expect(html).toContain("--on-accent: #ffffff; --danger: #a3341f; }");
		expect(html).toContain("--on-accent: #0f201e; --danger: #f0a08f; } }");
		expect(html).toContain("<title>H - Portikus</title>");
	});
});
