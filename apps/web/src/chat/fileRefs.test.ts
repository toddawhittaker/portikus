import { describe, expect, test } from "vitest";
import { knownFiles, parseFileRef, proseCandidates } from "./fileRefs";

const ROOT = "/home/student/projects/site";

describe("parseFileRef", () => {
	test("a relative path, with or without ./, is the project's", () => {
		expect(parseFileRef("src/main.ts", "site")).toEqual({ path: "src/main.ts" });
		expect(parseFileRef("./src/main.ts", "site")).toEqual({ path: "src/main.ts" });
		expect(parseFileRef("index.html", "site")).toEqual({ path: "index.html" });
	});

	test("a path under the project folder is the project's", () => {
		expect(parseFileRef(`${ROOT}/src/main.ts`, "site")).toEqual({
			path: "src/main.ts",
		});
	});

	test("path:line and path:line:column point at the line", () => {
		expect(parseFileRef("src/main.ts:12", "site")).toEqual({
			path: "src/main.ts",
			line: 12,
		});
		expect(parseFileRef(`${ROOT}/a.py:3:7`, "site")).toEqual({ path: "a.py", line: 3 });
		expect(parseFileRef("a.py:0", "site")).toEqual({ path: "a.py" });
	});

	test("paths outside the project are not file references", () => {
		for (const text of [
			"~/.claude/plans/plan.md",
			"/etc/passwd",
			"/home/student/projects/other/a.ts",
			`${ROOT}/../other/a.ts`,
			"../secrets.txt",
			"src/../../x.ts",
			"https://example.com/a.ts",
			"C:/a.ts",
		]) {
			expect(parseFileRef(text, "site"), text).toBeNull();
		}
	});

	test("an absolute path needs the project's name to be placed", () => {
		expect(parseFileRef(`${ROOT}/a.ts`, undefined)).toBeNull();
	});

	test("text with spaces, or nothing, is not a path", () => {
		expect(parseFileRef("npm run dev", "site")).toBeNull();
		expect(parseFileRef("", "site")).toBeNull();
		expect(parseFileRef("./", "site")).toBeNull();
	});
});

describe("proseCandidates", () => {
	const words = (text: string) =>
		proseCandidates(text).map(({ start, end }) => text.slice(start, end));

	test("words with a slash or an extension, without the punctuation around them", () => {
		expect(
			words("Open (src/main.ts), then index.html. See src/app.ts:12; and “notes.md”."),
		).toEqual(["src/main.ts", "index.html", "src/app.ts:12", "notes.md"]);
	});

	test("plain words, and a full stop that ends a sentence, are not candidates", () => {
		expect(words("Run the tests. Then Makefile and README stay words.")).toEqual([]);
	});
});

describe("knownFiles", () => {
	const listing = (names: [string, "file" | "dir"][]) => [
		{
			entries: names.map(([name, type]) => ({ name, type, size: 1, mtimeMs: 1 })),
			truncated: false,
		},
	];

	test("files in fetched listings and Git's changed paths are known; deleted ones are not", () => {
		const known = knownFiles(
			[
				[
					"",
					listing([
						["index.html", "file"],
						["src", "dir"],
					]),
				],
				["src", listing([["main.ts", "file"]])],
			],
			{
				repo: true,
				branch: "main",
				detached: false,
				upstream: null,
				ahead: 0,
				behind: 0,
				conflicts: 0,
				entries: [
					{ path: "lib/util.ts", x: ".", y: "M", unmerged: false },
					{ path: "old.ts", x: ".", y: "D", unmerged: false },
				],
				ignored: [],
				truncated: false,
			},
		);
		expect([...known.files].sort()).toEqual([
			"index.html",
			"lib/util.ts",
			"src/main.ts",
		]);
		expect([...known.changed]).toEqual(["lib/util.ts"]);
	});
});
