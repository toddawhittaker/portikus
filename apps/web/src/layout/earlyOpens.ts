/**
 * Tabs a student opens before the saved layout arrives (SPEC.md §9.3). The
 * layout's load would replace them, so each is recorded and added back to
 * the loaded layout the way it was first opened.
 */
import type { ProjectLayout } from "@portikus/contracts";
import { movedPath } from "../files/paths.js";
import * as tree from "./tree.js";

/** A tab opened before the saved layout arrived, and how to open it again. */
export interface EarlyOpen {
	/** The pane id, or the tab id of a preview, that the open showed. */
	id: string;
	/** The path of a file open, so a rename before the layout loads can follow it. */
	file?: string;
	open: (layout: ProjectLayout) => { layout: ProjectLayout; tabId: string };
}

export function earlyFile(path: string): EarlyOpen {
	return {
		id: tree.fileTabId(path),
		file: path,
		open: (layout) => tree.openFile(layout, path),
	};
}

/** The early opens after `from` moved to `to`: a file under it is opened at its new path. */
export function retargetEarly(
	early: EarlyOpen[],
	from: string,
	to: string,
): EarlyOpen[] {
	return early.map((opened) => {
		const moved = opened.file === undefined ? null : movedPath(opened.file, from, to);
		return moved === null ? opened : earlyFile(moved);
	});
}

export function earlyPreview(port: number): EarlyOpen {
	return {
		id: tree.previewTabId(port),
		open: (layout) => tree.openPreview(layout, port),
	};
}

/** A terminal the saved layout already places stays where it is. */
export function earlyTerminal(terminalId: string): EarlyOpen {
	return {
		id: terminalId,
		open: (layout) => {
			const tabId = tree.tabOfPane(layout, terminalId);
			if (tabId !== null) return { layout, tabId };
			return { layout: tree.addTab(layout, terminalId, terminalId), tabId: terminalId };
		},
	};
}

function holds(layout: ProjectLayout, id: string): boolean {
	return (
		tree.tabOfPane(layout, id) !== null || layout.tabs.some((tab) => tab.id === id)
	);
}

/**
 * Add the early opens still open in `before` back to `loaded`, in order.
 * Returns the new layout and the tab each open landed in, oldest first.
 */
export function addBackEarly(
	early: EarlyOpen[],
	before: ProjectLayout,
	loaded: ProjectLayout,
): { layout: ProjectLayout; tabIds: string[] } {
	let layout = loaded;
	const tabIds: string[] = [];
	for (const opened of early) {
		if (!holds(before, opened.id)) continue;
		const reopened = opened.open(layout);
		layout = reopened.layout;
		tabIds.push(reopened.tabId);
	}
	return { layout, tabIds };
}
