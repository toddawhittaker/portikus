/**
 * The centre work area: the terminal tabs, their splits, and the saved
 * layout of one project (SPEC.md §7.5, §8, §9.3, §10.2). A coding-agent
 * launcher creates an ordinary terminal and names the agent.
 */
import {
	DndContext,
	DragOverlay,
	MeasuringStrategy,
	pointerWithin,
} from "@dnd-kit/core";
import type { ProjectLayout, SplitNode } from "@portikus/contracts";
import {
	Button,
	ConfirmDialog,
	ConfirmDialogRoot,
	EmptyState,
	IconButton,
	Menu,
	MenuItem,
	MenuLabel,
	MenuRoot,
	MenuTrigger,
	type TabItem,
	Tabs,
} from "@portikus/ui";
import { useEffect, useRef, useState } from "react";
import { useCourseProfile } from "../editor/settingsQueries.js";
import { baseName, displayName } from "../files/paths.js";
import { useLayoutPersistence } from "../layout/persist.js";
import { useRemoteFocusFallback } from "../layout/remoteFocus.js";
import { useLayout, useLayoutStore } from "../layout/store.js";
import { filePaths, fileTabId, terminalIds } from "../layout/tree.js";
import { PreviewPicker } from "../preview/PreviewPicker.js";
import { useShowRightPane } from "../shell/rightPane.js";
import {
	marksByTerminal,
	useAgentStatus,
	useAgentStatusStore,
} from "../terminal/codingAgentStatus.js";
import { TerminalGroup } from "../terminal/TerminalGroup.js";
import { useTerminals } from "../terminal/useTerminals.js";
import { LauncherItems } from "./LauncherItems.js";
import { dropTreeFiles, type MoveIntoTarget } from "./moveInto.js";
import { focusAfterPane } from "./paneFocus.js";
import { usePointerDismiss } from "./pointerDismiss.js";
import { TreeFileDrop } from "./TreeFileDrop.js";
import { tabItem } from "./tabItems.js";
import { type UrlIntents, useUrlIntents } from "./urlIntents.js";
import { usePaneActions } from "./usePaneActions.js";
import { TabStripDrop, usePaneDrag } from "./usePaneDrag.js";
import { useTerminalPlacement } from "./useTerminalPlacement.js";
import "./work.css";

/**
 * Radix focuses a menu trigger when the menu closes, and that programmatic
 * focus paints the focus ring. A pointer dismiss leaves the trigger at rest.
 * A keyboard dismiss still focuses it. `declineTriggerFocus` is for an action
 * that moves the keyboard itself, so the trigger must not take it back.
 */
function useLauncherMenuFocus() {
	const { pointer, track } = usePointerDismiss();
	const launched = useRef(false);
	const open = useRef(false);

	function onOpenChange(next: boolean) {
		open.current = next;
		track(next);
	}

	function declineTriggerFocus() {
		if (open.current) launched.current = true;
	}

	function onCloseAutoFocus(event: Event) {
		const launchedFromMenu = launched.current;
		launched.current = false;
		if (pointer.current || launchedFromMenu) {
			event.preventDefault();
			pointer.current = false;
		}
	}

	return { onOpenChange, onCloseAutoFocus, declineTriggerFocus };
}

/**
 * What closing a tab would lose: edits not on disk, by file name when there
 * is one, and the terminals it ends.
 */
function closeTabWarning(unsaved: string[], terminals: number): string {
	const first = unsaved[0];
	const files =
		first === undefined
			? null
			: unsaved.length === 1
				? `${displayName(baseName(first))} has changes that are not saved.`
				: `${unsaved.length} files have changes that are not saved.`;
	const ends = terminals === 1 ? "ends its terminal" : "ends all of its terminals";
	if (files === null)
		return `It has ${terminals} terminals. Closing the tab ends them all.`;
	if (terminals === 0) return `${files} Closing the tab discards them.`;
	return `${files} Closing the tab discards them and ${ends}.`;
}

/** What a closing tab or file pane asks before it drops anything. */
interface CloseQuestion {
	title: string;
	description: string;
	confirmLabel: string;
	onConfirm: () => void;
}

export interface WorkAreaProps extends UrlIntents {
	workspaceId: string;
	projectId: string;
	projectPath: string;
}

/** The empty screen's buttons, so the one pressed can show it is working. */
type EmptyChoice = "terminal" | "claude" | "codex";

export function WorkArea({
	workspaceId,
	projectId,
	projectPath,
	...urlIntents
}: WorkAreaProps) {
	const store = useLayoutStore(projectId);
	const layout = useLayout(store, (state) => state.layout);
	const activeTabId = useLayout(store, (state) => state.activeTabId);
	const focusedPaneId = useLayout(store, (state) => state.focusedPaneId);
	const pendingView = useLayout(store, (state) => state.pendingView);
	const diffBaseline = useLayout(store, (state) => state.diffBaseline);
	const unsavedTabs = useLayout(store, (state) => state.unsavedTabs);
	const loaded = useLayoutPersistence(workspaceId, projectId, store);
	const terminals = useTerminals(workspaceId, projectId, true);
	const [closingTabId, setClosingTabId] = useState<string | null>(null);
	const [closingFilePath, setClosingFilePath] = useState<string | null>(null);
	// A file pane the dialog confirmed closing, with the layout it was in; the
	// dialog's focus trap holds the keyboard until it closes.
	const closedFilePane = useRef<{ layout: ProjectLayout; pane: string } | null>(null);
	const [emptyCreating, setEmptyCreating] = useState<EmptyChoice | null>(null);
	// Open when set; `replacing` is a refused preview tab the choice replaces.
	const [pickingPreview, setPickingPreview] = useState<{
		replacing: string | null;
	} | null>(null);
	const showRightPane = useShowRightPane();
	// Traditional hides the agent launchers only; nothing is blocked (SPEC.md §8.7).
	const traditional = useCourseProfile() === "traditional";
	const strip = useRef<HTMLDivElement | null>(null);
	const drag = usePaneDrag({
		tabs: layout.tabs,
		strip,
		moveLeaf: (tabId, dragged, target, edge) =>
			store.getState().moveLeaf(tabId, dragged, target, edge),
		moveLeafToNewTab: (dragged, index) =>
			store.getState().moveLeafToNewTab(dragged, index),
		activateTab: (tabId) => store.getState().setActive(tabId),
	});
	const { draggedPane, dragTarget } = drag;
	const area = useRef<HTMLDivElement | null>(null);
	const remoteFocusNote = useRemoteFocusFallback(store, area);
	// Where a file dragged from the tree would land (SPEC.md §9.3).
	const [treeTarget, setTreeTarget] = useState<MoveIntoTarget | null>(null);

	/** Open a file dragged from the tree beside a pane, or move its open pane there. */
	function dropTargetIn(tabId: string) {
		const fromPane = drag.dropTargetIn(tabId);
		if (fromPane) return fromPane;
		return treeTarget?.tabId === tabId
			? { paneId: treeTarget.paneId, edge: treeTarget.edge }
			: null;
	}
	const launcherMenu = useLauncherMenuFocus();

	// Until both lists are in, an empty layout only means not loaded yet.
	const showEmpty =
		layout.tabs.length === 0 &&
		loaded &&
		(terminals.loaded || terminals.error !== null);
	const byId = new Map(terminals.terminals.map((terminal) => [terminal.id, terminal]));

	// Once the saved layout is in, every terminal list answer decides which
	// panes exist: new terminals get a tab, gone terminals lose their pane.
	// An ended terminal with no pane stays out of the way: it is history in the
	// listing, not a pane (SPEC.md §9.7). The two joined id lists are the
	// effect's keys, so it re-runs when a terminal appears, goes, or ends.
	const terminalIdKey = terminals.terminals.map((terminal) => terminal.id).join(",");
	const endedTerminalIds = terminals.terminals
		.filter((terminal) => terminal.endedAt != null)
		.map((terminal) => terminal.id)
		.join(",");
	useEffect(() => {
		if (!loaded || !terminals.loaded) return;
		const ids = terminalIdKey === "" ? [] : terminalIdKey.split(",");
		const ended = endedTerminalIds === "" ? [] : endedTerminalIds.split(",");
		store.getState().reconcile(ids, ended);
	}, [loaded, terminals.loaded, terminalIdKey, endedTerminalIds, store]);

	useUrlIntents(store, loaded, terminals, urlIntents);

	const { openTerminalTab, openTab, split, resume, newChat, replace, closeTerminal } =
		useTerminalPlacement(workspaceId, store, terminals, byId);

	/**
	 * The empty screen's buttons stay off while their tab is being made, so a
	 * second press cannot open a second tab; they come back if it fails.
	 */
	async function openFromEmpty(which: EmptyChoice, open: () => Promise<void>) {
		if (emptyCreating) return;
		setEmptyCreating(which);
		try {
			await open();
		} finally {
			setEmptyCreating(null);
		}
	}

	function launcher(): HTMLElement | null {
		return (
			strip.current?.querySelector<HTMLElement>('[data-testid="launcher"]') ?? null
		);
	}

	/** Close from the pane's menu: the keyboard moves on rather than being lost. */
	function closePane(terminalId: string) {
		panes.moveFocusOff(terminalId);
		closeTerminal(terminalId);
	}

	/**
	 * A shell that ended takes its pane away. If the student was typing in it,
	 * focus goes to the New control rather than being lost (SPEC.md §9.7).
	 * Not to a neighbour: panes that end together, as in a restart, would
	 * hand the keyboard to each other and then drop it.
	 */
	function terminalExited(terminalId: string) {
		const pane = document.querySelector(`[data-testid="terminal-pane-${terminalId}"]`);
		if (pane?.contains(document.activeElement)) launcher()?.focus();
		closeTerminal(terminalId);
	}

	function closeTab(tabId: string) {
		const tab = layout.tabs.find((item) => item.id === tabId);
		if (!tab) return;
		// A file or preview tab holds no process, so closing it is just the tab.
		if (tab.root.type === "file" || tab.root.type === "preview") {
			store.getState().closeTab(tabId);
			setClosingTabId(null);
			return;
		}
		// Files in the tab's splits close with it; its terminals go once the
		// server has ended them.
		const ids = terminalIds(tab.root);
		if (ids.length === 0) store.getState().closeTab(tabId);
		else for (const path of filePaths(tab.root)) store.getState().closeFile(path);
		for (const terminalId of ids) closeTerminal(terminalId);
		setClosingTabId(null);
	}

	/** Close a file's pane from its menu; the keyboard moves on rather than being lost. */
	function closeFile(path: string) {
		panes.moveFocusOff(fileTabId(path));
		store.getState().closeFile(path);
	}

	/** A pane whose file has edits not on disk asks first, as its tab would (SPEC.md §8.3). */
	function requestCloseFile(path: string) {
		if (unsavedTabs[fileTabId(path)]) setClosingFilePath(path);
		else closeFile(path);
	}

	/** Terminals in the tab that are still running; closing the tab ends only those. */
	function liveTerminalCount(root: SplitNode): number {
		return terminalIds(root).filter((id) => byId.get(id)?.endedAt == null).length;
	}

	/** Files in the tab with edits not on disk. */
	function unsavedFiles(root: SplitNode): string[] {
		return filePaths(root).filter((path) => unsavedTabs[fileTabId(path)] ?? false);
	}

	function requestCloseTab(tabId: string) {
		const tab = layout.tabs.find((item) => item.id === tabId);
		if (!tab) return;
		if (liveTerminalCount(tab.root) > 1 || unsavedFiles(tab.root).length > 0) {
			setClosingTabId(tabId);
			return;
		}
		closeTab(tabId);
	}

	// Mod+Alt+T opens a terminal from anywhere in the work area. The listener is
	// registered once; the ref keeps it pointed at the newest handler.
	const openTerminalTabRef = useRef(openTerminalTab);
	openTerminalTabRef.current = openTerminalTab;
	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			if (!event.altKey || !(event.ctrlKey || event.metaKey)) return;
			if (event.key.toLowerCase() !== "t") return;
			event.preventDefault();
			void openTerminalTabRef.current();
		}
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const agentSnapshot = useAgentStatus();
	const agentMarks = marksByTerminal(agentSnapshot);
	// A chat's tab shows its conversation title once it has one (ADR 0074).
	const chatTitles = new Map(
		agentSnapshot.terminals.flatMap((item) =>
			item.title ? [[item.terminalId, item.title] as const] : [],
		),
	);
	const agentStatus = useAgentStatusStore();
	// The terminals in the tab on screen are the ones the student is looking at.
	const activeTab = layout.tabs.find((tab) => tab.id === activeTabId);
	const viewingKey = activeTab ? terminalIds(activeTab.root).join(",") : "";
	useEffect(() => {
		if (!agentStatus) return;
		agentStatus.setViewing(viewingKey === "" ? [] : viewingKey.split(","));
		return () => agentStatus.setViewing([]);
	}, [agentStatus, viewingKey]);

	const items: TabItem[] = layout.tabs.map((tab) =>
		tabItem(tab, {
			focusedPaneId,
			unsavedTabs,
			terminals: byId,
			agentMarks,
			chatTitles,
		}),
	);

	const panes = usePaneActions({
		store,
		layout,
		activeTabId,
		strip,
		items,
		newControl: launcher,
		closeTab,
	});

	const closingTab = layout.tabs.find((tab) => tab.id === closingTabId);
	const closing: CloseQuestion | null = closingTab
		? {
				title: "Close this tab?",
				description: closeTabWarning(
					unsavedFiles(closingTab.root),
					liveTerminalCount(closingTab.root),
				),
				confirmLabel: "Close tab",
				onConfirm: () => panes.confirmCloseTab(closingTab.id),
			}
		: closingFilePath !== null
			? {
					title: "Close this file?",
					description: `${displayName(baseName(closingFilePath))} has changes that are not saved. Closing the file discards them.`,
					confirmLabel: "Close file",
					onConfirm: () => {
						closedFilePane.current = { layout, pane: fileTabId(closingFilePath) };
						store.getState().closeFile(closingFilePath);
						setClosingFilePath(null);
					},
				}
			: null;

	function dismissClose() {
		setClosingTabId(null);
		setClosingFilePath(null);
	}

	/** Where the keyboard lands as the dialog closes: the pane or tab that took over. */
	function focusAfterCloseDialog(): HTMLElement | null {
		const closed = closedFilePane.current;
		closedFilePane.current = null;
		if (closed === null) return panes.focusAfterCloseDialog();
		const next = focusAfterPane(closed.layout, closed.pane, launcher());
		if (next) store.getState().setFocused(next);
		// Nothing took the keyboard: answer null, not the body, so the dialog's
		// own return of focus runs (SPEC.md §25.8).
		const active = document.activeElement;
		return active instanceof HTMLElement &&
			active !== document.body &&
			area.current?.contains(active)
			? active
			: null;
	}

	return (
		<DndContext
			sensors={drag.sensors}
			collisionDetection={pointerWithin}
			// A tab opened mid-drag shows panes that measured nothing when the
			// drag began, so the drop areas are measured as the drag goes.
			measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
			{...drag.handlers}
		>
			<TreeFileDrop
				area={area}
				layout={layout}
				onTarget={setTreeTarget}
				onDrop={(paths, target) => dropTreeFiles(store.getState, paths, target)}
			/>
			<div className="pk-work-area" data-testid="work-area" ref={area}>
				{/* Always mounted, so the move of focus is announced (SPEC.md §25.8). */}
				<p
					role="status"
					aria-live="polite"
					className="sr-only"
					data-testid="layout-announce"
				>
					{remoteFocusNote}
				</p>
				<TabStripDrop strip={strip} testId="work-tabs" target={dragTarget}>
					<Tabs
						tabs={items}
						activeId={activeTabId ?? ""}
						label={`Open tabs in ${projectPath}`}
						onSelect={(id) => store.getState().setActive(id)}
						onClose={requestCloseTab}
						onReorder={(from, to) => store.getState().moveTab(from, to)}
						actions={
							<MenuRoot onOpenChange={launcherMenu.onOpenChange}>
								<MenuTrigger asChild={true}>
									<IconButton
										icon="plus"
										label="New tab"
										size="sm"
										data-testid="launcher"
										aria-haspopup="menu"
									/>
								</MenuTrigger>
								<Menu label="New tab" onCloseAutoFocus={launcherMenu.onCloseAutoFocus}>
									<MenuLabel>Open in {projectPath}</MenuLabel>
									<LauncherItems
										testIdPrefix="launcher"
										traditional={traditional}
										terminalShortcut={["Mod", "Alt", "T"]}
										onLaunch={(launch) => {
											launcherMenu.declineTriggerFocus();
											void openTab(launch);
										}}
									/>
									<MenuItem
										icon="preview"
										onSelect={() => setPickingPreview({ replacing: null })}
									>
										<span data-testid="launcher-preview">Preview</span>
									</MenuItem>
								</Menu>
							</MenuRoot>
						}
					/>
				</TabStripDrop>

				{terminals.error ? (
					<p className="pk-work-error" role="alert">
						{terminals.error}
					</p>
				) : null}

				{showEmpty ? (
					<EmptyState
						icon="terminal"
						title="No terminals open"
						actions={
							<>
								<Button
									variant="primary"
									iconStart="terminal"
									data-testid="empty-open-terminal"
									loading={emptyCreating === "terminal"}
									disabled={emptyCreating !== null && emptyCreating !== "terminal"}
									onClick={() => void openFromEmpty("terminal", openTerminalTab)}
								>
									Open a terminal
								</Button>
								{traditional ? null : (
									<>
										<Button
											variant="secondary"
											iconStart="agent"
											data-testid="empty-open-claude"
											loading={emptyCreating === "claude"}
											disabled={emptyCreating !== null && emptyCreating !== "claude"}
											onClick={() =>
												void openFromEmpty("claude", () =>
													openTab({ kind: "chat", agent: "claude" }),
												)
											}
										>
											Claude Code <span className="sr-only">chat</span>
										</Button>
										<Button
											variant="secondary"
											iconStart="agent"
											data-testid="empty-open-codex"
											loading={emptyCreating === "codex"}
											disabled={emptyCreating !== null && emptyCreating !== "codex"}
											onClick={() =>
												void openFromEmpty("codex", () =>
													openTab({ kind: "chat", agent: "codex" }),
												)
											}
										>
											Codex <span className="sr-only">chat</span>
										</Button>
									</>
								)}
							</>
						}
					>
						{traditional
							? "Open a terminal. The + in the tab bar also opens previews."
							: "Open a terminal or start a coding agent. The + in the tab bar also opens a terminal version of each agent, and previews."}
					</EmptyState>
				) : (
					layout.tabs.map((tab) => (
						<TerminalGroup
							key={tab.id}
							tabId={tab.id}
							root={tab.root}
							terminals={byId}
							workspaceId={workspaceId}
							projectId={projectId}
							visible={tab.id === activeTabId}
							focusedPaneId={focusedPaneId}
							onFocus={(id) => store.getState().setFocused(id)}
							splitItems={(id, direction) => (
								<LauncherItems
									testIdPrefix={`split-${direction === "row" ? "right" : "down"}`}
									traditional={traditional}
									onLaunch={(launch) => void split(id, direction, launch)}
								/>
							)}
							onRename={(id, name) => void terminals.rename(id, name)}
							onSetTheme={(id, theme) => void terminals.setTheme(id, theme)}
							onClose={closePane}
							onExited={terminalExited}
							onReplace={(id) => void replace(id)}
							onResume={(id) => void resume(id)}
							onNewChat={(id) => void newChat(id)}
							onResize={(path, sizes) => store.getState().resize(tab.id, path, sizes)}
							onShowRunning={() => showRightPane("running")}
							onChoosePreviewPort={() => setPickingPreview({ replacing: tab.id })}
							onLeave={panes.leaveTerminal}
							onMoveToNewTab={panes.moveToNewTab}
							moveTargetsFor={panes.moveTargetsFor}
							onMoveInto={panes.moveInto}
							onCloseFile={requestCloseFile}
							pendingViews={pendingView}
							consumePendingView={(id) => store.getState().consumePendingView(id)}
							diffBaselines={diffBaseline}
							onUnsavedChange={(id, unsaved) =>
								store.getState().setTabUnsaved(id, unsaved)
							}
							dropTarget={dropTargetIn(tab.id)}
						/>
					))
				)}

				{pickingPreview ? (
					<PreviewPicker
						onClose={() => setPickingPreview(null)}
						onOpen={(port) => {
							if (pickingPreview.replacing) {
								store.getState().closeTab(pickingPreview.replacing);
							}
							setPickingPreview(null);
							store.getState().openPreview(port);
						}}
					/>
				) : null}

				<ConfirmDialogRoot
					open={closing !== null}
					onOpenChange={(open) => {
						if (!open) dismissClose();
					}}
				>
					<ConfirmDialog
						title={closing?.title ?? ""}
						description={closing?.description ?? ""}
						confirmLabel={closing?.confirmLabel ?? ""}
						onConfirm={() => closing?.onConfirm()}
						onCancel={dismissClose}
						returnFocusTo={focusAfterCloseDialog}
					/>
				</ConfirmDialogRoot>
			</div>
			{/* The dragged pane stays put; only its title follows the pointer. */}
			<DragOverlay dropAnimation={null}>
				{draggedPane ? (
					<div className="pk-term-drag" data-testid="pane-drag-overlay">
						{draggedPane.title}
					</div>
				) : null}
			</DragOverlay>
		</DndContext>
	);
}
