import { expect, test } from "vitest";
import {
	CloneUrl,
	CreateProjectRequest,
	DuplicateProjectRequest,
	displayNameFromDirectory,
	MAX_PROJECT_NAME_LENGTH,
	MAX_SPLIT_DEPTH,
	Project,
	ProjectLayout,
	ProjectList,
	ProjectPath,
	ProjectSlug,
	ProjectTemplate,
	ProjectTemplateList,
	parseProjectTemplates,
	projectNameFromRepository,
	SplitNode,
	StarterProjectRequest,
	StarterProjectResponse,
	slugify,
	UpdateProjectRequest,
} from "./index.js";

const sampleProject = {
	id: "550e8400-e29b-41d4-a716-446655440000",
	workspaceId: "550e8400-e29b-41d4-a716-446655440111",
	slug: "intro-to-java",
	name: "Intro to Java",
	path: "/home/student/projects/intro-to-java",
	state: "active",
	source: "new",
	isGitRepo: true,
	missing: false,
	createdAt: "2026-01-01T00:00:00.000Z",
	archivedAt: null,
};

test("Project round-trips a complete record", () => {
	expect(Project.parse(sampleProject)).toEqual(sampleProject);
});

test("Project accepts unknown git and missing state", () => {
	const unknown = { ...sampleProject, isGitRepo: null, missing: null };
	expect(Project.parse(unknown)).toEqual(unknown);
});

test("Project rejects a bad slug, state or source", () => {
	expect(Project.safeParse({ ...sampleProject, slug: "Bad Slug" }).success).toBe(false);
	expect(Project.safeParse({ ...sampleProject, state: "deleted" }).success).toBe(false);
	expect(Project.safeParse({ ...sampleProject, source: "magic" }).success).toBe(false);
});

test("ProjectList wraps projects", () => {
	expect(ProjectList.parse({ projects: [sampleProject] }).projects).toHaveLength(1);
});

test("ProjectSlug enforces the pattern", () => {
	expect(ProjectSlug.safeParse("a").success).toBe(true);
	expect(ProjectSlug.safeParse("my-project-1").success).toBe(true);
	expect(ProjectSlug.safeParse("-leading").success).toBe(false);
	expect(ProjectSlug.safeParse("Upper").success).toBe(false);
	expect(ProjectSlug.safeParse("has_underscore").success).toBe(false);
	expect(ProjectSlug.safeParse("").success).toBe(false);
	expect(ProjectSlug.safeParse("a".repeat(63)).success).toBe(true);
	expect(ProjectSlug.safeParse("a".repeat(64)).success).toBe(false);
});

test("slugify lowercases and joins runs of other characters", () => {
	expect(slugify("Intro to Java")).toBe("intro-to-java");
	expect(slugify("CS  101 -- Lab #3!")).toBe("cs-101-lab-3");
	expect(slugify("  spaced  ")).toBe("spaced");
});

test("slugify truncates to 63 characters without a trailing hyphen", () => {
	const slug = slugify(`${"a".repeat(62)} b`);
	expect(slug).toBe("a".repeat(62));
	expect(slugify("a".repeat(80))).toBe("a".repeat(63));
});

test("slugify returns an empty string when nothing is usable", () => {
	expect(slugify("!!!")).toBe("");
	expect(slugify("")).toBe("");
});

test("every slugify result that is not empty is a valid slug", () => {
	for (const name of ["Intro to Java", "CS  101 -- Lab #3!", "  spaced  ", "9 lives"]) {
		expect(ProjectSlug.safeParse(slugify(name)).success).toBe(true);
	}
});

test("CloneUrl accepts the allowed transports", () => {
	for (const url of [
		"https://github.com/example/repo.git",
		"http://git.internal/example/repo.git",
		"ssh://git@github.com/example/repo.git",
		"git@github.com:example/repo.git",
	]) {
		expect(CloneUrl.safeParse(url).success).toBe(true);
	}
});

test("CloneUrl rejects local and command transports", () => {
	for (const url of [
		"file:///etc/passwd",
		"ext::sh -c whoami",
		"/home/student/projects/demo",
		"git://github.com/example/repo.git",
	]) {
		expect(CloneUrl.safeParse(url).success).toBe(false);
	}
});

test("CloneUrl rejects credentials in the URL", () => {
	for (const url of [
		"https://user:pass@github.com/example/repo.git",
		"https://token@github.com/example/repo.git",
		"http://user:pass@git.internal/example/repo.git",
		"ssh://user:pass@github.com/example/repo.git",
	]) {
		expect(CloneUrl.safeParse(url).success).toBe(false);
	}
	// The scp form and a bare ssh username carry no secret and stay allowed.
	expect(CloneUrl.safeParse("git@github.com:example/repo.git").success).toBe(true);
	expect(CloneUrl.safeParse("ssh://git@github.com/example/repo.git").success).toBe(
		true,
	);
	// An @ later in the path is not userinfo.
	expect(CloneUrl.safeParse("https://github.com/example/re@po.git").success).toBe(true);
});

test("CloneUrl refuses a password, a query or a fragment, built at run time", () => {
	// Built here, not written out, so the commit carries no credential-shaped text.
	const secret = ["s3", "cr", "et"].join("");
	const host = "git.example";
	for (const url of [
		`https://student:${secret}@${host}/a/repo.git`,
		`ssh://student:${secret}@${host}/a/repo.git`,
		`https://${host}/a/repo.git?token=${secret}`,
		`https://${host}/a/repo.git#${secret}`,
		`ssh://git@${host}/a/repo.git?${secret}`,
		`git@${host}:a/repo.git?${secret}`,
		`git@${host}:a/repo.git#${secret}`,
	]) {
		expect(CloneUrl.safeParse(url).success).toBe(false);
	}
	for (const url of [
		`git@${host}:a/repo.git`,
		`ssh://git@${host}/a/repo.git`,
		`https://${host}/a/repo.git`,
	]) {
		expect(CloneUrl.safeParse(url).success).toBe(true);
	}
});

test("CloneUrl rejects an option-looking argument", () => {
	expect(CloneUrl.safeParse("--upload-pack=whoami").success).toBe(false);
	expect(CloneUrl.safeParse("-https://github.com/example/repo").success).toBe(false);
});

test("CloneUrl rejects whitespace and control characters", () => {
	expect(CloneUrl.safeParse("https://host/a b").success).toBe(false);
	expect(CloneUrl.safeParse("https://host/a\nb").success).toBe(false);
	const nul = String.fromCharCode(0);
	expect(CloneUrl.safeParse(`https://host/a${nul}b`).success).toBe(false);
	const del = String.fromCharCode(127);
	expect(CloneUrl.safeParse(`https://host/a${del}b`).success).toBe(false);
	expect(CloneUrl.safeParse("").success).toBe(false);
});

test("ProjectTemplate and its list validate the url", () => {
	const template = { name: "Java starter", url: "https://git.example/java.git" };
	expect(ProjectTemplate.parse(template)).toEqual(template);
	expect(ProjectTemplateList.parse({ templates: [template] }).templates).toHaveLength(
		1,
	);
	expect(ProjectTemplate.safeParse({ name: "bad", url: "file:///tmp/x" }).success).toBe(
		false,
	);
});

test("parseProjectTemplates reads name=url pairs", () => {
	expect(
		parseProjectTemplates(
			"Java starter=https://git.example/java.git, Python=ssh://git@git.example/py.git",
		),
	).toEqual([
		{ name: "Java starter", url: "https://git.example/java.git" },
		{ name: "Python", url: "ssh://git@git.example/py.git" },
	]);
});

test("parseProjectTemplates returns nothing for an empty value", () => {
	expect(parseProjectTemplates("")).toEqual([]);
	expect(parseProjectTemplates("  ,  ")).toEqual([]);
});

test("parseProjectTemplates throws on a malformed entry", () => {
	expect(() => parseProjectTemplates("no-equals-sign")).toThrow();
	expect(() => parseProjectTemplates("=https://git.example/x.git")).toThrow();
	expect(() => parseProjectTemplates("bad=file:///tmp/x")).toThrow();
});

test("CreateProjectRequest defaults gitInit to true and rejects extras", () => {
	expect(CreateProjectRequest.parse({ name: "Demo", source: "new" })).toEqual({
		name: "Demo",
		source: "new",
		gitInit: true,
	});
	expect(
		CreateProjectRequest.safeParse({ name: "Demo", source: "new", slug: "demo" })
			.success,
	).toBe(false);
});

test("CreateProjectRequest requires a url for clone and a template for template", () => {
	expect(
		CreateProjectRequest.safeParse({ name: "Demo", source: "clone" }).success,
	).toBe(false);
	expect(
		CreateProjectRequest.safeParse({
			name: "Demo",
			source: "clone",
			url: "https://git.example/x.git",
		}).success,
	).toBe(true);
	expect(
		CreateProjectRequest.safeParse({ name: "Demo", source: "template" }).success,
	).toBe(false);
	expect(
		CreateProjectRequest.safeParse({
			name: "Demo",
			source: "template",
			template: "Java starter",
		}).success,
	).toBe(true);
});

test("CreateProjectRequest forbids a url or template for a new project", () => {
	expect(
		CreateProjectRequest.safeParse({
			name: "Demo",
			source: "new",
			url: "https://git.example/x.git",
		}).success,
	).toBe(false);
	expect(
		CreateProjectRequest.safeParse({
			name: "Demo",
			source: "new",
			template: "Java starter",
		}).success,
	).toBe(false);
});

test("UpdateProjectRequest needs at least one field", () => {
	expect(UpdateProjectRequest.parse({ name: "Renamed" })).toEqual({ name: "Renamed" });
	expect(UpdateProjectRequest.parse({ state: "archived" })).toEqual({
		state: "archived",
	});
	expect(UpdateProjectRequest.safeParse({}).success).toBe(false);
	expect(UpdateProjectRequest.safeParse({ slug: "x" }).success).toBe(false);
});

test("DuplicateProjectRequest requires a name and rejects extras", () => {
	expect(DuplicateProjectRequest.parse({ name: "Copy" })).toEqual({ name: "Copy" });
	expect(DuplicateProjectRequest.safeParse({}).success).toBe(false);
	expect(
		DuplicateProjectRequest.safeParse({ name: "Copy", slug: "copy" }).success,
	).toBe(false);
});

const leaf = (id: string) => ({ type: "leaf" as const, terminalId: id });
const terminalA = "550e8400-e29b-41d4-a716-446655440001";
const terminalB = "550e8400-e29b-41d4-a716-446655440002";

test("SplitNode accepts a leaf and a nested split", () => {
	expect(SplitNode.parse(leaf(terminalA))).toEqual(leaf(terminalA));

	const nested = {
		type: "split",
		direction: "row",
		sizes: [50, 50],
		children: [
			leaf(terminalA),
			{
				type: "split",
				direction: "column",
				sizes: [30, 70],
				children: [leaf(terminalB), leaf(terminalA)],
			},
		],
	};
	expect(SplitNode.parse(nested)).toEqual(nested);
});

test("SplitNode rejects a leaf without a terminal id and a one-child split", () => {
	expect(SplitNode.safeParse({ type: "leaf" }).success).toBe(false);
	expect(SplitNode.safeParse({ type: "leaf", terminalId: "not-a-uuid" }).success).toBe(
		false,
	);
	expect(
		SplitNode.safeParse({
			type: "split",
			direction: "row",
			sizes: [100],
			children: [leaf(terminalA)],
		}).success,
	).toBe(false);
});

test("SplitNode requires one size per child", () => {
	expect(
		SplitNode.safeParse({
			type: "split",
			direction: "row",
			sizes: [100],
			children: [leaf(terminalA), leaf(terminalB)],
		}).success,
	).toBe(false);
});

test("ProjectLayout holds tabs of split trees", () => {
	const layout = {
		tabs: [
			{ id: "tab-1", root: leaf(terminalA) },
			{
				id: "tab-2",
				root: {
					type: "split",
					direction: "column",
					sizes: [50, 50],
					children: [leaf(terminalA), leaf(terminalB)],
				},
			},
		],
	};
	expect(ProjectLayout.parse(layout)).toEqual(layout);
	expect(ProjectLayout.parse({ tabs: [] })).toEqual({ tabs: [] });
	expect(
		ProjectLayout.safeParse({ tabs: [{ id: "", root: leaf(terminalA) }] }).success,
	).toBe(false);
});

test("ProjectLayout does not cap the number of tabs", () => {
	function tabs(count: number) {
		return {
			tabs: Array.from({ length: count }, (_, index) => ({
				id: `tab-${index}`,
				root: leaf(terminalA),
			})),
		};
	}
	expect(ProjectLayout.safeParse(tabs(17)).success).toBe(true);
	expect(ProjectLayout.safeParse(tabs(200)).success).toBe(true);
});

test("ProjectLayout caps the length of a terminal tab id", () => {
	const ok = { tabs: [{ id: "t".repeat(64), root: leaf(terminalA) }] };
	const tooLong = { tabs: [{ id: "t".repeat(65), root: leaf(terminalA) }] };
	expect(ProjectLayout.safeParse(ok).success).toBe(true);
	expect(ProjectLayout.safeParse(tooLong).success).toBe(false);
});

test("a file or diff tab id must match its path", () => {
	// The id is long by nature, so only the path bounds it.
	const path = `src/${"a".repeat(200)}.ts`;
	const ok = { tabs: [{ id: `file:${path}`, root: { type: "file", path } }] };
	expect(ProjectLayout.safeParse(ok).success).toBe(true);
	const wrong = {
		tabs: [{ id: "tab-1", root: { type: "file", path: "src/app.ts" } }],
	};
	expect(ProjectLayout.safeParse(wrong).success).toBe(false);
	const wrongKind = {
		tabs: [{ id: "file:src/app.ts", root: { type: "diff", path: "src/app.ts" } }],
	};
	expect(ProjectLayout.safeParse(wrongKind).success).toBe(false);
});

test("ProjectLayout holds a file tab and a diff tab of the same path", () => {
	const layout = {
		tabs: [
			{ id: "file:src/app.ts", root: { type: "file", path: "src/app.ts" } },
			{ id: "diff:src/app.ts", root: { type: "diff", path: "src/app.ts" } },
		],
	};
	expect(ProjectLayout.parse(layout)).toEqual(layout);
});

/** A tab named `id` holding a row split of `children`. */
function splitTab(id: string, children: unknown[]) {
	const size = 100 / children.length;
	return {
		id,
		root: {
			type: "split",
			direction: "row",
			sizes: children.map(() => size),
			children,
		},
	};
}

test("ProjectLayout lets a file share a split with a terminal", () => {
	// A student reads code beside the shell that builds it (SPEC.md §8.3).
	const mixed = {
		tabs: [splitTab("tab-1", [leaf(terminalA), { type: "file", path: "src/app.ts" }])],
	};
	expect(ProjectLayout.parse(mixed)).toEqual(mixed);
});

test("ProjectLayout keeps previews and diff nodes out of splits", () => {
	for (const whole of [
		{ type: "preview", port: 3000 },
		{ type: "diff", path: "src/app.ts" },
	]) {
		const nested = { tabs: [splitTab("tab-1", [leaf(terminalA), whole])] };
		expect(ProjectLayout.safeParse(nested).success).toBe(false);
	}
});

test("ProjectLayout refuses one path in a split and in a tab of its own", () => {
	const twice = {
		tabs: [
			splitTab("tab-1", [leaf(terminalA), { type: "file", path: "src/app.ts" }]),
			{ id: "file:src/app.ts", root: { type: "file", path: "src/app.ts" } },
		],
	};
	expect(ProjectLayout.safeParse(twice).success).toBe(false);
});

test("ProjectLayout refuses one path twice in the same split", () => {
	const twice = {
		tabs: [
			splitTab("tab-1", [
				{ type: "file", path: "src/app.ts" },
				{ type: "file", path: "src/app.ts" },
			]),
		],
	};
	expect(ProjectLayout.safeParse(twice).success).toBe(false);
});

test("ProjectLayout refuses the same path open twice as a file", () => {
	const twice = {
		tabs: [
			{ id: "file:src/app.ts", root: { type: "file", path: "src/app.ts" } },
			{ id: "file:src/app.ts ", root: { type: "file", path: "src/app.ts" } },
		],
	};
	expect(ProjectLayout.safeParse(twice).success).toBe(false);
});

test("ProjectPath refuses paths that leave the project", () => {
	expect(ProjectPath.safeParse("src/app.ts").success).toBe(true);
	for (const bad of ["", "/etc/passwd", "a\\b", "../secret", "a/./b", "a/../b"]) {
		expect(ProjectPath.safeParse(bad).success).toBe(false);
	}
	expect(ProjectPath.safeParse("a\u0000b").success).toBe(false);
	expect(ProjectPath.safeParse("a".repeat(1_025)).success).toBe(false);
});

test("ProjectLayout refuses two tabs with the same id", () => {
	// Two tabs with one id render on top of each other in the browser.
	const clashing = {
		tabs: [
			{ id: "t", root: leaf(terminalA) },
			{ id: "t", root: leaf(terminalB) },
		],
	};
	expect(ProjectLayout.safeParse(clashing).success).toBe(false);
	const distinct = {
		tabs: [
			{ id: "t", root: leaf(terminalA) },
			{ id: "u", root: leaf(terminalB) },
		],
	};
	expect(ProjectLayout.safeParse(distinct).success).toBe(true);
});

test("ProjectLayout caps how deep a split tree may nest", () => {
	function nest(depth: number): unknown {
		if (depth <= 1) return leaf(terminalA);
		return {
			type: "split",
			direction: "row",
			sizes: [50, 50],
			children: [nest(depth - 1), leaf(terminalB)],
		};
	}
	expect(
		ProjectLayout.safeParse({ tabs: [{ id: "t", root: nest(MAX_SPLIT_DEPTH) }] })
			.success,
	).toBe(true);
	expect(
		ProjectLayout.safeParse({ tabs: [{ id: "t", root: nest(MAX_SPLIT_DEPTH + 1) }] })
			.success,
	).toBe(false);
});

test("ProjectLayout refuses a split tree nested far past the limit without overflowing the stack", () => {
	// Built bottom-up so the test itself does not recurse. Ten thousand levels
	// still fit in the API's 1 MiB body limit.
	for (const depth of [1_000, 10_000]) {
		let root: unknown = leaf(terminalA);
		for (let i = 1; i < depth; i++) {
			root = {
				type: "split",
				direction: "row",
				sizes: [50, 50],
				children: [root, leaf(terminalB)],
			};
		}
		const parse = () => ProjectLayout.safeParse({ tabs: [{ id: "t", root }] });
		expect(parse).not.toThrow();
		expect(parse().success).toBe(false);
	}
});

/** A folder name becomes the project's display name. */
test("displayNameFromDirectory capitalises the words of a directory name", () => {
	expect(displayNameFromDirectory("project-name")).toBe("Project Name");
	expect(displayNameFromDirectory("my_site2")).toBe("My Site2");
	expect(displayNameFromDirectory("todo")).toBe("Todo");
	expect(displayNameFromDirectory("cs101-lab_3")).toBe("Cs101 Lab 3");
	expect(displayNameFromDirectory("-leading--and_trailing_")).toBe(
		"Leading And Trailing",
	);
	expect(displayNameFromDirectory("myProject")).toBe("MyProject");
});

test("displayNameFromDirectory falls back to the directory name and fits the field", () => {
	expect(displayNameFromDirectory("-")).toBe("-");
	expect(displayNameFromDirectory("")).toBe("");
	const long = displayNameFromDirectory(`${"a".repeat(62)}-b`);
	expect(long.length).toBeLessThanOrEqual(MAX_PROJECT_NAME_LENGTH);
});

test("a clone's name comes from the README's first heading, formatting removed", () => {
	expect(
		projectNameFromRepository({
			readme:
				"Intro line\n\n```\n# not a heading\n```\n\n## **IPEDS** [Oracle](https://x.y) ##\n",
		}),
	).toBe("IPEDS Oracle");
	expect(projectNameFromRepository({ readme: "# `todo` _app_ <img src=x>\n" })).toBe(
		"todo app",
	);
});

test("a clone's name drops emoji from the README heading", () => {
	expect(projectNameFromRepository({ readme: "# 📡 pfSense Docker Alias\n" })).toBe(
		"pfSense Docker Alias",
	);
	expect(projectNameFromRepository({ readme: "# Rocket 🚀 Launcher 👍🏽\n" })).toBe(
		"Rocket Launcher",
	);
	expect(projectNameFromRepository({ readme: "# Todo App\n" })).toBe("Todo App");
	expect(
		projectNameFromRepository({
			readme: "# 🚀 👨‍👩‍👧 ❤️\n",
			packageJson: JSON.stringify({ displayName: "Todo API" }),
		}),
	).toBe("Todo API");
});

test("without a README heading the name falls back to package.json, then pyproject.toml", () => {
	expect(
		projectNameFromRepository({
			readme: "no heading\n",
			packageJson: JSON.stringify({ name: "todo-api", displayName: "Todo API" }),
		}),
	).toBe("Todo API");
	expect(projectNameFromRepository({ packageJson: '{"name":"@me/todo-api"}' })).toBe(
		"Todo Api",
	);
	expect(
		projectNameFromRepository({
			packageJson: "not json",
			pyproject: '[build-system]\nname = "no"\n[project]\nname = "grade_book"\n',
		}),
	).toBe("Grade Book");
	expect(
		projectNameFromRepository({ pyproject: '[tool.poetry]\nname = "calc"\n' }),
	).toBe("Calc");
	expect(
		projectNameFromRepository({ readme: "#\n", packageJson: "[]" }),
	).toBeUndefined();
	expect(projectNameFromRepository({})).toBeUndefined();
});

test("a very long heading is trimmed to the name limit at a word break", () => {
	const name = projectNameFromRepository({ readme: `# ${"word ".repeat(40)}\n` });
	expect(name?.length).toBeLessThanOrEqual(MAX_PROJECT_NAME_LENGTH);
	expect(name?.endsWith("word")).toBe(true);
	const solid = projectNameFromRepository({ readme: `# ${"x".repeat(200)}\n` });
	expect(solid).toBe("x".repeat(MAX_PROJECT_NAME_LENGTH));
});

test("CreateProjectRequest allows nameFromRepository only for a clone", () => {
	expect(
		CreateProjectRequest.safeParse({
			name: "Demo",
			source: "clone",
			url: "https://github.com/a/b.git",
			nameFromRepository: true,
		}).success,
	).toBe(true);
	expect(
		CreateProjectRequest.safeParse({
			name: "Demo",
			source: "new",
			nameFromRepository: true,
		}).success,
	).toBe(false);
});

test("a clone's name drops flag emoji but keeps trademark signs", () => {
	expect(projectNameFromRepository({ readme: "# 🇺🇸 Census Tool\n" })).toBe(
		"Census Tool",
	);
	expect(projectNameFromRepository({ readme: "# Acme™ Tools\n" })).toBe("Acme™ Tools");
	expect(projectNameFromRepository({ readme: "# Foo® ©Bar\n" })).toBe("Foo® ©Bar");
});

test("a clone's name drops keycap emoji together with their digit", () => {
	expect(projectNameFromRepository({ readme: "# 1\u{FE0F}\u{20E3} Step One\n" })).toBe(
		"Step One",
	);
	expect(
		projectNameFromRepository({ readme: "# 2\u{20E3} #\u{FE0F}\u{20E3} Tags\n" }),
	).toBe("Tags");
	expect(projectNameFromRepository({ readme: "# Lab 2\n" })).toBe("Lab 2");
});

test("a starter request carries only a starter id", () => {
	const starterId = "650e8400-e29b-41d4-a716-446655440009";
	expect(StarterProjectRequest.parse({ starterId })).toEqual({ starterId });
	expect(StarterProjectRequest.safeParse({ starterId: "lab-1" }).success).toBe(false);
	// The template or repository comes from the stored launch, never the browser.
	expect(
		StarterProjectRequest.safeParse({ starterId, url: "https://example.test/x.git" })
			.success,
	).toBe(false);
});

test("a starter response says whether the project was created", () => {
	const body = { project: { ...sampleProject, state: "archived" }, created: false };
	expect(StarterProjectResponse.parse(body)).toEqual(body);
	expect(StarterProjectResponse.safeParse({ project: sampleProject }).success).toBe(
		false,
	);
});
