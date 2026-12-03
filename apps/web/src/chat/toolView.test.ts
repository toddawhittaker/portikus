import { expect, test } from "vitest";
import type { ChatItem } from "./chatStore.js";
import {
	collabReceivers,
	collabTitle,
	diffLines,
	isPlanCall,
	mcpCall,
	previewText,
	projectPath,
	requestedTitle,
	toolLabel,
	toolLine,
	toolView,
} from "./toolView";

test("a row names the kind of tool, its verb and what it acted on", () => {
	expect(toolLine("Read", { file_path: "src/a.ts" }, "Read a file")).toEqual({
		icon: "file",
		verb: { done: "Read", doing: "Reading", pending: "Read" },
		target: "a.ts",
		literal: true,
		path: "src/a.ts",
		added: 0,
		removed: 0,
		detail: null,
	});
	expect(toolLine("Write", { file_path: "b.md", content: "x" }, "").path).toBeNull();
	expect(toolLine("Grep", { pattern: "x", path: "src" }, "").target).toBe("x in src");
	expect(toolLine("Glob", { pattern: "*.ts" }, "").icon).toBe("list");
	expect(toolLine("WebSearch", { query: "zod" }, "").verb?.done).toBe(
		"Searched the web for",
	);
	expect(toolLine("Bash", { command: "ls" }, "").icon).toBe("terminal");
	const notebook = toolLine("NotebookEdit", { notebook_path: "nb/plot.ipynb" }, "");
	expect([notebook.verb?.done, notebook.target, notebook.path]).toEqual([
		"Edited",
		"plot.ipynb",
		"nb/plot.ipynb",
	]);
});

test("a one-line command is left out of the opened row; a longer one stays", () => {
	expect(toolLine("Bash", { command: "pnpm test" }, "").detail).toBeNull();
	expect(toolLine("Bash", { command: "a\nb" }, "").detail).toEqual({
		kind: "command",
		command: "a\nb",
	});
});

test("an edit counts the lines it added and removed across its changes", () => {
	const line = toolLine(
		"MultiEdit",
		{
			file_path: "a.ts",
			edits: [
				{ old_string: "x\ny", new_string: "x\nz" },
				{ old_string: "1", new_string: "2\n3" },
			],
		},
		"",
	);
	expect([line.added, line.removed]).toEqual([3, 2]);
});

test("an unknown tool, or input without what the verb needs, keeps the title", () => {
	expect(toolLine("Screenshot", { url: "x" }, "the page")).toMatchObject({
		icon: "box",
		verb: null,
		target: "the page",
		literal: false,
	});
	expect(toolLine("Read", {}, "Read it")).toMatchObject({
		verb: null,
		target: "Read it",
	});
	expect(toolLine("Read", "nonsense", "t").verb).toBeNull();
});

test("common tools read as their command, path, pattern or address", () => {
	expect(toolView("Bash", { command: "pnpm test\n--run" }, "Run tests")).toEqual({
		summary: "pnpm test …",
		literal: true,
		detail: { kind: "command", command: "pnpm test\n--run" },
	});
	expect(toolView("Read", { file_path: "src/a.ts" }, "").summary).toBe("src/a.ts");
	expect(toolView("Grep", { pattern: "TODO", path: "src" }, "").summary).toBe(
		"TODO in src",
	);
	expect(toolView("Grep", { pattern: "TODO", glob: "*.ts" }, "").summary).toBe(
		"TODO in *.ts",
	);
	expect(toolView("Grep", { pattern: "TODO" }, "").summary).toBe("TODO");
	expect(toolView("Glob", { pattern: "**/*.css", path: "web" }, "").summary).toBe(
		"**/*.css in web",
	);
	expect(toolView("Glob", { pattern: "**/*.css" }, "").summary).toBe("**/*.css");
	expect(toolView("WebFetch", { url: "https://example.com" }, "").summary).toBe(
		"https://example.com",
	);
	expect(toolView("WebSearch", { query: "zod enums" }, "")).toEqual({
		summary: "zod enums",
		literal: false,
		detail: null,
	});
});

test("an edit and a write carry their file and change", () => {
	expect(
		toolView("Edit", { file_path: "a.ts", old_string: "x", new_string: "y" }, "")
			.detail,
	).toEqual({ kind: "edit", path: "a.ts", changes: [{ before: "x", after: "y" }] });
	expect(
		toolView(
			"MultiEdit",
			{
				file_path: "a.ts",
				edits: [{ old_string: "1", new_string: "2" }, { nonsense: true }],
			},
			"",
		).detail,
	).toEqual({ kind: "edit", path: "a.ts", changes: [{ before: "1", after: "2" }] });
	expect(toolView("MultiEdit", { file_path: "a.ts", edits: [] }, "").detail).toBeNull();
	expect(toolView("Edit", { file_path: "a.ts" }, "").detail).toBeNull();
	expect(toolView("Write", { file_path: "b.md", content: "# Hi" }, "").detail).toEqual({
		kind: "write",
		path: "b.md",
		content: "# Hi",
	});
	expect(toolView("Write", { file_path: "b.md" }, "").detail).toBeNull();
	expect(toolView("Write", { notebook_path: "n.ipynb" }, "").summary).toBe("n.ipynb");
});

test("an unknown tool, or input missing what is expected, falls back to the title", () => {
	const fallback = { summary: "the home page", literal: false, detail: null };
	expect(toolView("Screenshot", { url: "x" }, "the home page")).toEqual(fallback);
	expect(toolView("Bash", "not an object", "the home page")).toEqual(fallback);
	for (const name of [
		"Bash",
		"Read",
		"Edit",
		"Write",
		"Grep",
		"Glob",
		"WebFetch",
		"WebSearch",
	]) {
		expect(toolView(name, {}, "the home page")).toEqual(fallback);
	}
});

test("a diff keeps shared lines as context around what changed", () => {
	expect(diffLines("a\nb\nc", "a\nB\nc")).toEqual([
		{ kind: "same", text: "a" },
		{ kind: "removed", text: "b" },
		{ kind: "added", text: "B" },
		{ kind: "same", text: "c" },
	]);
	expect(diffLines("x", "x\ny")).toEqual([
		{ kind: "same", text: "x" },
		{ kind: "added", text: "y" },
	]);
	expect(diffLines("", "new")).toEqual([
		{ kind: "removed", text: "" },
		{ kind: "added", text: "new" },
	]);
});

test("long text is cut to its first lines, and trailing blank lines do not count", () => {
	expect(previewText("a\nb\n\n", 2)).toEqual({ shown: "a\nb", hidden: 0 });
	expect(previewText("1\n2\n3\n4", 2)).toEqual({ shown: "1\n2", hidden: 2 });
	expect(previewText("one")).toEqual({ shown: "one", hidden: 0 });
});

test("a path under the project's directory becomes the project's own path", () => {
	expect(projectPath("demo", "/home/student/projects/demo/src/a.ts")).toBe("src/a.ts");
	expect(projectPath("demo", "src/a.ts")).toBe("src/a.ts");
	expect(projectPath(undefined, "src/a.ts")).toBe("src/a.ts");
});

test("a path outside the project, or before the slug is known, is not the project's", () => {
	expect(projectPath("demo", "/home/student/projects/demo-2/a.ts")).toBeNull();
	expect(projectPath("demo", "/home/student/projects/demo/")).toBeNull();
	expect(projectPath("demo", "/home/student/.bashrc")).toBeNull();
	expect(projectPath(undefined, "/home/student/projects/demo/a.ts")).toBeNull();
});

test("a path is normalised: . and empty segments go, and .. is resolved inside the project", () => {
	expect(projectPath("demo", "./src//a.ts")).toBe("src/a.ts");
	expect(projectPath("demo", "src/../a.ts")).toBe("a.ts");
	expect(projectPath("demo", "/home/student/projects/demo/src/./a.ts")).toBe(
		"src/a.ts",
	);
	// The same file by a relative and an absolute path is one path.
	expect(projectPath("demo", "/home/student/projects/demo/src/a.ts")).toBe(
		projectPath("demo", "./src/a.ts"),
	);
});

test("a path that leaves the project, or cannot be a ProjectPath, is not the project's", () => {
	expect(projectPath("demo", "../x")).toBeNull();
	expect(projectPath("demo", "src/../../x")).toBeNull();
	expect(projectPath("demo", "/home/student/projects/demo/../x")).toBeNull();
	expect(projectPath("demo", "/home/student/projects/demo/../demo-2/x")).toBeNull();
	expect(projectPath("demo", "src\\a.ts")).toBeNull();
	expect(projectPath("demo", "a\0b")).toBeNull();
	expect(projectPath("demo", "")).toBeNull();
	expect(projectPath("demo", ".")).toBeNull();
});

/** What a row reads as when it is done: the verb and what it acted on. */
function said(name: string, input: unknown, title = "") {
	const line = toolLine(name, input, title);
	return `${line.verb?.done ?? name}${line.target ? ` ${line.target}` : ""}`;
}

test("a Codex command reads as the one action Codex saw in it", () => {
	const row = (action: unknown, command = "cat src/a.ts") =>
		said("commandExecution", { command, actions: [action] });
	expect(row({ type: "read", path: "src/a.ts" })).toBe("Read a.ts");
	expect(row({ type: "listFiles", path: "src" }, "ls src")).toBe("Listed files in src");
	expect(row({ type: "listFiles", path: null }, "ls")).toBe("Listed files");
	expect(row({ type: "search", query: "todo", path: null }, "rg todo")).toBe(
		"Searched for todo",
	);
	expect(row({ type: "search", query: "todo", path: "src" }, "rg todo src")).toBe(
		"Searched for todo in src",
	);
	const read = toolLine(
		"commandExecution",
		{
			command: "cat src/a.ts",
			actions: [{ type: "read", path: "src/a.ts" }],
		},
		"",
	);
	expect([read.icon, read.path, read.detail]).toEqual([
		"file",
		"src/a.ts",
		{ kind: "command", command: "cat src/a.ts" },
	]);
	// The tenses of a running and of a refused call.
	expect(
		toolLine(
			"commandExecution",
			{ command: "ls", actions: [{ type: "listFiles", path: "src" }] },
			"",
		).verb,
	).toEqual({
		done: "Listed files in",
		doing: "Listing files in",
		pending: "List files in",
	});
});

test("a Codex command with no known action, or several, reads as the command", () => {
	for (const actions of [
		[{ type: "unknown" }],
		[],
		undefined,
		[
			{ type: "read", path: "a" },
			{ type: "read", path: "b" },
		],
		[{ type: "read", path: null }],
		[{ type: "search", query: null, path: "src" }],
		["nonsense"],
	]) {
		const line = toolLine("commandExecution", { command: "make test", actions }, "");
		expect([line.icon, line.verb?.done, line.target, line.detail]).toEqual([
			"terminal",
			"Ran",
			"make test",
			null,
		]);
	}
	expect(toolLine("commandExecution", { actions: [] }, "Run it")).toMatchObject({
		verb: null,
		target: "Run it",
	});
	// A long command keeps its full text in the opened row.
	expect(
		toolLine("commandExecution", { command: "a\nb", actions: [] }, "").detail,
	).toEqual({ kind: "command", command: "a\nb" });
});

const UPDATE_DIFF = "@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail\n";

test("a Codex file change reads each file's unified diff", () => {
	const view = toolView(
		"fileChange",
		{ changes: [{ path: "/p/a.ts", kind: "update", diff: UPDATE_DIFF }] },
		"",
	);
	expect(view.detail).toEqual({
		kind: "files",
		files: [
			{
				path: "/p/a.ts",
				kind: "update",
				movePath: null,
				added: 1,
				removed: 1,
				lines: [
					{ kind: "same", text: "@@ -1,3 +1,3 @@" },
					{ kind: "same", text: "keep" },
					{ kind: "removed", text: "old" },
					{ kind: "added", text: "new" },
					{ kind: "same", text: "tail" },
				],
			},
		],
	});
});

test("a file change's header lines and no-newline marks are not drawn", () => {
	const diff = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n";
	const view = toolView(
		"fileChange",
		{ changes: [{ path: "x", kind: "update", diff }] },
		"",
	);
	const lines = view.detail?.kind === "files" ? view.detail.files[0]?.lines : [];
	expect(lines?.map((line) => `${line.kind}:${line.text}`)).toEqual([
		"same:@@ -1 +1 @@",
		"removed:a",
		"added:b",
	]);
});

test("a new file's content is all added, and a deleted file's is all removed", () => {
	const line = toolLine(
		"fileChange",
		{
			changes: [{ path: "/p/new.txt", kind: "add", diff: "one\ntwo\n" }],
		},
		"",
	);
	expect([line.verb?.done, line.target, line.added, line.removed, line.path]).toEqual([
		"Created",
		"/p/new.txt",
		2,
		0,
		null,
	]);
	const gone = toolLine(
		"fileChange",
		{ changes: [{ path: "/p/old.txt", kind: "delete", diff: "x\ny\nz\n" }] },
		"",
	);
	expect([gone.verb?.done, gone.added, gone.removed]).toEqual(["Deleted", 0, 3]);
	// A full diff of a new file is read the same way.
	const full = toolLine(
		"fileChange",
		{ changes: [{ path: "n", kind: "add", diff: "@@ -0,0 +1,2 @@\n+a\n+b\n" }] },
		"",
	);
	expect([full.added, full.removed]).toEqual([2, 0]);
});

test("a moved file, a mix of changes and a pair of files each read plainly", () => {
	const moved = toolLine(
		"fileChange",
		{
			changes: [
				{
					path: "/p/a.ts",
					kind: "update",
					movePath: "/p/b.ts",
					diff: "@@ -1 +1 @@\n-x\n+y\n",
				},
			],
		},
		"",
	);
	expect([moved.verb?.done, moved.target]).toEqual(["Moved", "/p/b.ts"]);
	const mixed = toolLine(
		"fileChange",
		{
			changes: [
				{ path: "a", kind: "add", diff: "1\n" },
				{ path: "b", kind: "delete", diff: "2\n3\n" },
			],
		},
		"",
	);
	expect([mixed.verb?.done, mixed.target, mixed.added, mixed.removed]).toEqual([
		"Changed",
		"2 files",
		1,
		2,
	]);
	const same = toolLine(
		"fileChange",
		{
			changes: [
				{ path: "a", kind: "update", diff: UPDATE_DIFF },
				{ path: "b", kind: "update", diff: UPDATE_DIFF },
			],
		},
		"",
	);
	expect([same.verb?.done, same.target]).toEqual(["Edited", "2 files"]);
	// The mapper sends the kind as a word and a rename's new path beside it; anything else is left out.
	const mapped = toolView(
		"fileChange",
		{
			changes: [
				{ path: "a", kind: "update", movePath: "c", diff: "" },
				{ path: "b", kind: "weird", diff: "" },
				{ path: "d", kind: { type: "update" }, diff: "" },
				"not a change",
			],
		},
		"",
	);
	expect(
		mapped.detail?.kind === "files" &&
			mapped.detail.files.map((f) => [f.kind, f.movePath]),
	).toEqual([["move", "c"]]);
});

test("a file change with nothing readable keeps its title", () => {
	expect(toolLine("fileChange", { changes: [] }, "Changed files")).toMatchObject({
		verb: null,
		target: "Changed files",
	});
	expect(toolLine("fileChange", { changes: "x" }, "t").verb).toBeNull();
});

test("Codex's web search, image view, dynamic tool and plan read like their Claude kin", () => {
	expect(said("webSearch", { query: "zod v4" })).toBe("Searched the web for zod v4");
	expect(toolLine("webSearch", { query: "q" }, "").icon).toBe("globe");
	const image = toolLine("imageView", { path: "/p/img/logo.png" }, "");
	expect([image.verb?.done, image.target, image.path, image.icon]).toEqual([
		"Viewed",
		"logo.png",
		"/p/img/logo.png",
		"file-image",
	]);
	expect(said("dynamicToolCall", { tool: "lookup", arguments: { id: 1 } })).toBe(
		"Used lookup",
	);
	expect(
		toolLine("dynamicToolCall", { tool: "lookup", arguments: { id: 1 } }, "").detail,
	).toEqual({ kind: "arguments", value: { id: 1 } });
	expect(
		toolLine("dynamicToolCall", { tool: "lookup", arguments: {} }, "").detail,
	).toBeNull();
	const plan = toolLine(
		"planSteps",
		{
			steps: [
				{ step: "Write a test", status: "completed" },
				{ step: "Fix it", status: "inProgress" },
				{ step: "Ship", status: "pending" },
			],
		},
		"",
	);
	expect([plan.verb?.done, plan.target, plan.icon]).toEqual([
		"Updated the plan",
		"1 of 3 steps done",
		"clipboard-list",
	]);
	expect(plan.detail).toEqual({
		kind: "steps",
		steps: [
			{ step: "Write a test", state: "done" },
			{ step: "Fix it", state: "inProgress" },
			{ step: "Ship", state: "todo" },
		],
	});
	expect(toolLine("planSteps", { steps: [] }, "Plan").verb).toBeNull();
	expect(toolLine("planSteps", {}, "Plan").verb).toBeNull();
	// A steps input on the plan-card row is not a plan to read.
	expect(
		toolLine("plan", { steps: [{ step: "a", status: "pending" }] }, "").verb,
	).toBeNull();
});

test("a plan card's own row shows the plan text, not a steps list", () => {
	const plan = toolLine("plan", { plan: "## Steps\n\n1. Write a test" }, "");
	expect([plan.verb?.done, plan.verb?.doing, plan.icon]).toEqual([
		"Proposed a plan",
		"Proposing a plan",
		"clipboard-list",
	]);
	expect(plan.target).toBe("");
	expect(plan.detail).toEqual({
		kind: "markdown",
		text: "## Steps\n\n1. Write a test",
	});
	expect(toolLine("plan", { plan: "" }, "Plan").verb).toBeNull();
	expect(toolLine("plan", {}, "Plan").verb).toBeNull();
	expect(toolLabel("plan", {})).toBe("Plan");
	expect(toolLabel("planSteps", {})).toBe("Plan steps");
});

test("a Codex subagent tool is told in verbs like Claude's Agent rows", () => {
	const one = ["child-1"];
	const cases: [string, string[], string][] = [
		["spawnAgent", one, "Started a subagent"],
		["sendInput", one, "Sent input to a subagent"],
		["sendMessage", one, "Sent a message to a subagent"],
		["followupTask", one, "Sent a follow-up to a subagent"],
		["resumeAgent", one, "Resumed a subagent"],
		["wait", one, "Waited for a subagent"],
		["wait", ["a", "b"], "Waited for 2 subagents"],
		["closeAgent", one, "Closed a subagent"],
		["interruptAgent", one, "Interrupted a subagent"],
		["listAgents", [], "Listed subagents"],
		["spawnAgent", [], "Started a subagent"],
	];
	for (const [tool, receivers, text] of cases) {
		expect(said("collabAgentToolCall", { tool, receivers })).toBe(text);
	}
	expect(
		toolLine("collabAgentToolCall", { tool: "spawnAgent", receivers: one }, "").icon,
	).toBe("agent");
	// A tool this does not know is a plain row with its name.
	expect(toolLine("collabAgentToolCall", { tool: "teleport" }, "t")).toMatchObject({
		verb: null,
	});
	expect(collabReceivers({ receivers: ["a", 3, "", "b"] })).toEqual(["a", "b"]);
	expect(collabReceivers(null)).toEqual([]);
});

test('both agents\' MCP calls read "Used tool \u00b7 server" with their arguments', () => {
	const claude = toolLine("mcp__github__create_issue", { title: "Bug" }, "");
	expect([claude.verb?.done, claude.target, claude.icon, claude.detail]).toEqual([
		"Used",
		"create_issue \u00b7 github",
		"layers",
		{ kind: "arguments", value: { title: "Bug" } },
	]);
	const codex = toolLine(
		"mcpToolCall",
		{ server: "github", tool: "create_issue", arguments: { title: "Bug" } },
		"",
	);
	expect([codex.verb?.done, codex.target, codex.detail]).toEqual([
		claude.verb?.done,
		claude.target,
		claude.detail,
	]);
	// A tool name may hold double underscores; the server is what comes first.
	expect(mcpCall("mcp__srv__a__b", {})).toEqual({
		server: "srv",
		tool: "a__b",
		arguments: {},
	});
	expect(mcpCall("mcp__srv", {})).toBeNull();
	expect(mcpCall("mcp____tool", {})).toBeNull();
	expect(mcpCall("mcp__srv__", {})).toBeNull();
	expect(mcpCall("mcpToolCall", { server: "s" })).toBeNull();
	expect(mcpCall("mcpToolCall", null)).toBeNull();
	// No arguments, no detail.
	expect(toolLine("mcpToolCall", { server: "s", tool: "t" }, "").detail).toBeNull();
	expect(toolLine("mcp__s__t", {}, "").detail).toBeNull();
	expect(toolLine("mcpToolCall", { server: "s" }, "title")).toMatchObject({
		verb: null,
		target: "title",
	});
});

test('Claude\'s Skill call reads "Used skill name"', () => {
	const line = toolLine("Skill", { skill: "pdf", args: "a.pdf" }, "");
	expect([line.verb?.done, line.verb?.doing, line.target]).toEqual([
		"Used skill",
		"Using skill",
		"pdf",
	]);
	expect(toolLine("Skill", {}, "Skill").verb).toBeNull();
});

test("a tool nobody knows is a plain row with its own name", () => {
	expect(toolLine("reasoning", {}, "")).toMatchObject({ verb: null, icon: "box" });
	expect(toolLine("contextCompaction", null, "")).toMatchObject({ verb: null });
});

test("a group of calls names Codex's tools as a student reads them", () => {
	expect(toolLabel("commandExecution", {})).toBe("Bash");
	expect(toolLabel("fileChange", {})).toBe("File change");
	expect(toolLabel("mcpToolCall", { server: "s", tool: "t" })).toBe("t");
	expect(toolLabel("mcp__s__t2", {})).toBe("t2");
	expect(toolLabel("Read", {})).toBe("Read");
	expect(toolLabel("somethingNew", {})).toBe("somethingNew");
});

test("a plan decision is told for either agent's plan call", () => {
	expect(isPlanCall("ExitPlanMode")).toBe(true);
	expect(isPlanCall("plan")).toBe(true);
	expect(isPlanCall("planSteps")).toBe(false);
	expect(isPlanCall("Bash")).toBe(false);
});

test("a Codex subagent is titled by its prompt's first line, cut and numbered", () => {
	expect(
		collabTitle({ receivers: ["a"], prompt: "  Fix the build\nthen test" }, "a"),
	).toBe("Fix the build");
	expect(collabTitle({ receivers: ["a", "b"], prompt: "Look" }, "b")).toBe("Look (2)");
	const long = collabTitle({ receivers: ["a"], prompt: "x".repeat(100) }, "a");
	expect(long).toBe(`${"x".repeat(59)}…`);
	expect(collabTitle({ receivers: ["a"], prompt: "Look" }, "z")).toBeNull();
	expect(collabTitle({ receivers: ["a"], prompt: "\n" }, "a")).toBeNull();
	expect(collabTitle({ receivers: ["a"] }, "a")).toBeNull();
});

test("a subagent opened from the list takes its title from the row that started it", () => {
	const row = (id: string, name: string, input: unknown) =>
		({ kind: "tool", id, name, input }) as unknown as ChatItem;
	const items = [
		row("a1", "Agent", { receivers: ["c1"], prompt: "Not this" }),
		row("c0", "collabAgentToolCall", { tool: "spawnAgent", receivers: ["c1"] }),
		row("c2", "collabAgentToolCall", {
			tool: "spawnAgent",
			receivers: ["c1"],
			prompt: "Find dead code",
		}),
	];
	expect(requestedTitle(items, "c1", "explorer")).toBe("Find dead code");
	expect(requestedTitle(items, "gone", "explorer")).toBe("explorer");
	expect(requestedTitle(items, "gone", "")).toBe("Subagent");
});

test("a message sent to a subagent does not title it", () => {
	const items = [
		{
			kind: "tool",
			id: "c1",
			name: "collabAgentToolCall",
			input: { tool: "sendInput", receivers: ["c1"], prompt: "Now run the tests" },
		},
	] as unknown as ChatItem[];
	expect(requestedTitle(items, "c1", "explorer")).toBe("explorer");
});

test("each known tool keeps its icon, verb, file target and label", () => {
	const inputs: Record<string, Record<string, unknown>> = {
		Bash: { command: "ls" },
		commandExecution: { command: "ls" },
		fileChange: { changes: [{ path: "a", kind: "add", diff: "x\n" }] },
		imageView: { path: "/p/a.png" },
		dynamicToolCall: { tool: "t" },
		Skill: { skill: "s" },
		plan: { plan: "p" },
		planSteps: { steps: [{ step: "s", status: "completed" }] },
		collabAgentToolCall: { tool: "spawnAgent", receivers: ["c"] },
		Read: { file_path: "/p/a.ts" },
		NotebookEdit: { notebook_path: "/p/a.ipynb" },
		Edit: { file_path: "/p/a.ts", old_string: "a", new_string: "b" },
		MultiEdit: { file_path: "/p/a.ts", edits: [{ old_string: "a", new_string: "b" }] },
		Write: { file_path: "/p/a.ts", content: "x" },
		Grep: { pattern: "x" },
		Glob: { pattern: "*.ts" },
		WebFetch: { url: "https://example.org" },
		WebSearch: { query: "q" },
		webSearch: { query: "q" },
		toString: { command: "ls" },
	};
	const rows = Object.entries(inputs).map(([name, input]) => {
		const line = toolLine(name, input, "title");
		return [
			name,
			line.icon,
			line.verb?.done ?? null,
			line.target,
			toolLabel(name, input),
		];
	});
	expect(rows).toEqual([
		["Bash", "terminal", "Ran", "ls", "Bash"],
		["commandExecution", "terminal", "Ran", "ls", "Bash"],
		["fileChange", "file-code", "Created", "a", "File change"],
		["imageView", "file-image", "Viewed", "a.png", "Image"],
		["dynamicToolCall", "box", "Used", "t", "Tool"],
		["Skill", "box", "Used skill", "s", "Skill"],
		["plan", "clipboard-list", "Proposed a plan", "", "Plan"],
		[
			"planSteps",
			"clipboard-list",
			"Updated the plan",
			"1 of 1 steps done",
			"Plan steps",
		],
		["collabAgentToolCall", "agent", "Started", "a subagent", "Subagent"],
		["Read", "file", "Read", "a.ts", "Read"],
		["NotebookEdit", "file-code", "Edited", "a.ipynb", "NotebookEdit"],
		["Edit", "file-code", "Edited", "a.ts", "Edit"],
		["MultiEdit", "file-code", "Edited", "a.ts", "MultiEdit"],
		["Write", "file-code", "Wrote", "a.ts", "Write"],
		["Grep", "search", "Searched for", "x", "Grep"],
		["Glob", "list", "Listed", "*.ts", "Glob"],
		["WebFetch", "globe", "Fetched", "https://example.org", "WebFetch"],
		["WebSearch", "globe", "Searched the web for", "q", "WebSearch"],
		["webSearch", "globe", "Searched the web for", "q", "Web search"],
		// A tool named like an object's own property is still an unknown tool.
		["toString", "box", null, "title", "toString"],
	]);
	// A file change or subagent call the row cannot read keeps the plain box.
	expect(toolLine("fileChange", { changes: [] }, "t").icon).toBe("box");
	expect(toolLine("collabAgentToolCall", { tool: "nope" }, "t").icon).toBe("box");
});
