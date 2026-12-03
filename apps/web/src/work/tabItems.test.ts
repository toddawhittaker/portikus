import type { ProjectLayout, Terminal } from "@portikus/contracts";
import { expect, test } from "vitest";
import type { AgentMark } from "../terminal/codingAgentStatus";
import { type TabItemContext, tabItem } from "./tabItems";

type Tab = ProjectLayout["tabs"][number];

const ONE = "44444444-4444-4444-8444-444444444444";
const TWO = "55555555-5555-4555-8555-555555555555";

function terminal(id: string, name: string, extra: Partial<Terminal> = {}): Terminal {
	return {
		id,
		workspaceId: "22222222-2222-4222-8222-222222222222",
		name,
		cwd: "/home/student/projects/todo-api",
		position: 0,
		projectId: "33333333-3333-4333-8333-333333333333",
		createdAt: "2026-01-01T00:00:00.000Z",
		theme: "dark",
		kind: "terminal",
		endedAt: null,
		...extra,
	};
}

function context(overrides: Partial<TabItemContext> = {}): TabItemContext {
	return {
		focusedPaneId: null,
		unsavedTabs: {},
		terminals: new Map(),
		agentMarks: new Map(),
		chatTitles: new Map(),
		...overrides,
	};
}

const split: Tab = {
	id: "tab1",
	root: {
		type: "split",
		direction: "row",
		sizes: [50, 50],
		children: [
			{ type: "leaf", terminalId: ONE },
			{ type: "file", path: "src/app.ts" },
			{ type: "leaf", terminalId: TWO },
		],
	},
};

const shell = terminal(ONE, "zsh");
const claude = terminal(TWO, "bash", { agent: "claude", kind: "terminal" });
const both = new Map([
	[ONE, shell],
	[TWO, claude],
]);

test("a split tab is named after its first pane when the focus is elsewhere", () => {
	const item = tabItem(split, context({ terminals: both, focusedPaneId: "other" }));
	expect(item).toMatchObject({
		id: "tab1",
		kind: "terminal",
		label: "zsh",
		testId: "tab-tab1",
	});
});

test("a split tab is named after its focused pane", () => {
	const item = tabItem(split, context({ terminals: both, focusedPaneId: TWO }));
	expect(item).toMatchObject({ kind: "claude", label: "Claude Code (TUI)" });
});

test("a split tab shows its most urgent mark", () => {
	const marks = new Map<string, AgentMark>([
		[ONE, { state: "working", unread: false }],
		[TWO, { state: "needs-input", unread: true }],
	]);
	const item = tabItem(split, context({ terminals: both, agentMarks: marks }));
	expect(item).toMatchObject({ agentState: "needs-input", unread: true });
});

test("a tab with no marks shows none", () => {
	const item = tabItem(split, context({ terminals: both }));
	expect(item.agentState).toBeUndefined();
	expect(item.unread).toBeUndefined();
});

test("a terminal tab is ended only when every terminal in it has ended", () => {
	const ended = { endedAt: "2026-01-02T00:00:00.000Z" };
	const oneEnded = new Map([
		[ONE, terminal(ONE, "zsh", ended)],
		[TWO, claude],
	]);
	expect(tabItem(split, context({ terminals: oneEnded })).ended).toBe(false);
	const allEnded = new Map([
		[ONE, terminal(ONE, "zsh", ended)],
		[TWO, terminal(TWO, "bash", ended)],
	]);
	expect(tabItem(split, context({ terminals: allEnded })).ended).toBe(true);
});

test("a terminal tab shows the dirty dot when a file in its split is unsaved", () => {
	expect(tabItem(split, context({ terminals: both })).dirty).toBe(false);
	const unsaved = { "file:src/app.ts": true };
	expect(tabItem(split, context({ terminals: both, unsavedTabs: unsaved })).dirty).toBe(
		true,
	);
});

test("a chat tab is labelled with its conversation title", () => {
	const chat = terminal(ONE, "zsh", { agent: "claude", kind: "chat" });
	const tab: Tab = { id: "t", root: { type: "leaf", terminalId: ONE } };
	const item = tabItem(
		tab,
		context({
			terminals: new Map([[ONE, chat]]),
			chatTitles: new Map([[ONE, "Fix tests"]]),
		}),
	);
	expect(item).toMatchObject({
		kind: "claude",
		label: "Fix tests",
		title: "Claude Code (GUI): Fix tests",
	});
});

test("a terminal tab whose record has not arrived is called Terminal", () => {
	const tab: Tab = { id: "t", root: { type: "leaf", terminalId: ONE } };
	expect(tabItem(tab, context())).toMatchObject({
		kind: "terminal",
		label: "Terminal",
	});
});

test("a file tab is labelled with the file name and titled with its path", () => {
	const tab: Tab = {
		id: "file:src/app.ts",
		root: { type: "file", path: "src/app.ts" },
	};
	expect(tabItem(tab, context())).toEqual({
		id: "file:src/app.ts",
		kind: "file",
		label: "app.ts",
		title: "src/app.ts",
		dirty: false,
		testId: "tab-file:src/app.ts",
	});
	const unsaved = { "file:src/app.ts": true };
	expect(tabItem(tab, context({ unsavedTabs: unsaved })).dirty).toBe(true);
});

test("a split of files alone is a file tab named after its first file", () => {
	const tab: Tab = {
		id: "files",
		root: {
			type: "split",
			direction: "column",
			sizes: [50, 50],
			children: [
				{ type: "file", path: "a/one.md" },
				{ type: "file", path: "b/two.md" },
			],
		},
	};
	expect(tabItem(tab, context())).toMatchObject({
		kind: "file",
		label: "one.md",
		title: "a/one.md",
	});
});

test("a diff tab is labelled with the file name", () => {
	const tab: Tab = {
		id: "diff:src/app.ts",
		root: { type: "diff", path: "src/app.ts" },
	};
	expect(tabItem(tab, context())).toMatchObject({
		kind: "diff",
		label: "app.ts",
		title: "src/app.ts",
		dirty: false,
	});
});

test("a preview tab is labelled with its port", () => {
	const tab: Tab = { id: "preview:3000", root: { type: "preview", port: 3000 } };
	expect(tabItem(tab, context())).toEqual({
		id: "preview:3000",
		kind: "preview",
		label: "Preview 3000",
		title: "Preview of port 3000",
		testId: "tab-preview:3000",
	});
});
