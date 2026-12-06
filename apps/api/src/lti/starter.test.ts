import { describe, expect, test } from "vitest";
import { parseStarterChoice, starterFromCustom } from "./starter.js";

/** Checking a starter choice from the picker or a link's parameters (ADR 0058, SPEC.md §7.2, §24.8). */

const TEMPLATES = [{ name: "Starter", url: "https://example.com/starter.git" }];

const MALFORMED = [
	["an IPv6 host with no closing bracket", "https://[bad/repo.git"],
	["a port that is not a number", "https://host:abc/repo.git"],
	["a port out of range", "https://host:99999/repo.git"],
	["a percent sign in the host", "https://exa%mple.com/repo.git"],
	["a forbidden character in the host", "https://ex<ample.com/repo.git"],
] as const;

const CREDENTIALS = [
	["a user name", "https://token@example.com/repo.git"],
	["a user name and password", "https://user:pass@example.com/repo.git"],
	["an empty user name and password", "https://:@example.com/repo.git"],
] as const;

describe("a repository starter", () => {
	test.each([...MALFORMED, ...CREDENTIALS])(
		"with %s is the repository problem, with a blank or an explicit name",
		(_label, repositoryUrl) => {
			expect(parseStarterChoice({ projectName: "", repositoryUrl }, TEMPLATES)).toBe(
				"repository",
			);
			expect(parseStarterChoice({ projectName: "Lab", repositoryUrl }, TEMPLATES)).toBe(
				"repository",
			);
		},
	);

	test("carries the parsed URL and is named from its parsed path", () => {
		expect(
			parseStarterChoice(
				{
					projectName: "",
					repositoryUrl: " https://GitHub.com/owner/ipeds-oracle.git ",
				},
				TEMPLATES,
			),
		).toEqual({
			projectName: "Ipeds Oracle",
			template: null,
			repositoryUrl: "https://github.com/owner/ipeds-oracle.git",
		});
	});

	test("a backslash in the authority is carried as the host the URL parser reads", () => {
		const choice = parseStarterChoice(
			{ projectName: "Lab", repositoryUrl: "https://\\example.com/repo.git" },
			TEMPLATES,
		);
		expect(choice).toMatchObject({ repositoryUrl: "https://example.com/repo.git" });
	});

	test.each([
		["ssh", "ssh://git@example.com/repo.git"],
		["scp-like", "git@example.com:repo.git"],
		["plain http", "http://example.com/repo.git"],
	])("a %s URL is the repository problem", (_label, repositoryUrl) => {
		expect(parseStarterChoice({ projectName: "Lab", repositoryUrl }, TEMPLATES)).toBe(
			"repository",
		);
	});

	test("a signed link naming a malformed repository is invalid, not an error", () => {
		for (const [, url] of [...MALFORMED, ...CREDENTIALS]) {
			expect(
				starterFromCustom(
					{ portikus_project: "Lab", portikus_repository: url },
					TEMPLATES,
				),
			).toBe("invalid");
		}
	});
});
