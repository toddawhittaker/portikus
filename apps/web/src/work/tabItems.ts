/**
 * What the tab strip shows for each tab of the work area (SPEC.md §9.3,
 * §10.2): its label, hover text, kind, agent mark, ended flag and unsaved dot.
 */
import type { ProjectLayout, Terminal } from "@portikus/contracts";
import type { TabItem } from "@portikus/ui";
import { baseName, displayName } from "../files/paths.js";
import { filePaths, fileTabId, terminalIds } from "../layout/tree.js";
import { agentLabel } from "../terminal/agentLabel.js";
import { type AgentMark, mostUrgent } from "../terminal/codingAgentStatus.js";

/**
 * A terminal tab's label and hover text: a chat's conversation title once it
 * has one (ADR 0074), else the agent's name or the terminal's.
 */
export function terminalTabText(
	terminal: Terminal | undefined,
	named: string | null,
	chatTitles: ReadonlyMap<string, string>,
): { label: string; title?: string } {
	const label = named ?? terminal?.name ?? "Terminal";
	const chatTitle = terminal?.kind === "chat" ? chatTitles.get(terminal.id) : undefined;
	return chatTitle ? { label: chatTitle, title: `${label}: ${chatTitle}` } : { label };
}

/** What deriving a tab's strip entry reads besides the tab itself. */
export interface TabItemContext {
	focusedPaneId: string | null;
	unsavedTabs: Readonly<Record<string, boolean>>;
	terminals: ReadonlyMap<string, Terminal>;
	agentMarks: ReadonlyMap<string, AgentMark>;
	chatTitles: ReadonlyMap<string, string>;
}

export function tabItem(
	tab: ProjectLayout["tabs"][number],
	context: TabItemContext,
): TabItem {
	const { focusedPaneId, unsavedTabs, terminals, agentMarks, chatTitles } = context;
	if (tab.root.type === "preview") {
		const port = tab.root.port;
		return {
			id: tab.id,
			kind: "preview" as const,
			label: `Preview ${port}`,
			title: `Preview of port ${port}`,
			testId: `tab-${tab.id}`,
		};
	}
	// A tab shows the unsaved dot when any file in it has edits not on disk.
	const files = filePaths(tab.root);
	const dirty = files.some((path) => unsavedTabs[fileTabId(path)] ?? false);
	const ids = terminalIds(tab.root);
	if (tab.root.type === "file" || tab.root.type === "diff" || ids.length === 0) {
		const path = tab.root.type === "diff" ? tab.root.path : (files[0] ?? "");
		return {
			id: tab.id,
			kind: tab.root.type === "diff" ? ("diff" as const) : ("file" as const),
			// The strip has no room for a path, so the file name is the label.
			label: displayName(baseName(path)),
			title: displayName(path),
			dirty,
			testId: `tab-${tab.id}`,
		};
	}
	// A split tab is named for its focused pane, so a tab never names one
	// pane while the keyboard is in another; otherwise for its first pane.
	const shownId =
		focusedPaneId !== null && ids.includes(focusedPaneId) ? focusedPaneId : ids[0];
	const first = shownId ? terminals.get(shownId) : undefined;
	// Claude Code and Codex share the agent icon and are named apart from a
	// shell (design system, Iconography). The terminal record is the source.
	const agent =
		first?.agent === "claude" || first?.agent === "codex" ? first.agent : null;
	const named = first ? agentLabel(first) : null;
	// A split tab shows its most urgent pane.
	const mark = mostUrgent(
		ids.flatMap((id) => {
			const found = agentMarks.get(id);
			return found ? [found] : [];
		}),
	);
	return {
		id: tab.id,
		kind: agent ?? "terminal",
		agentState: mark?.state,
		unread: mark?.unread,
		...terminalTabText(first, named, chatTitles),
		testId: `tab-${tab.id}`,
		ended: ids.length > 0 && ids.every((id) => terminals.get(id)?.endedAt != null),
		dirty,
	};
}
