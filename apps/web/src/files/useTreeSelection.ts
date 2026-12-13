/**
 * What the file tree's rows are and which are selected (SPEC.md §11.2): the
 * rows read back from the DOM in drawn order, clicks that select, and the
 * rows an action applies to. The selection itself lives in the row state
 * store, so a click redraws only the rows whose state changed.
 */
import { useCallback, useRef } from "react";
import { baseName, withoutNested } from "./paths.js";
import type { RowStateStore } from "./rowState.js";
import {
	actionTargets,
	type ClickModifiers,
	type FileNode,
	orderedSelection,
	pruneSelection,
	selectionAfterClick,
} from "./selection.js";
import { selectionAfterExtend, useFocusRepair } from "./treeKeys.js";

export function useTreeSelection(rowState: RowStateStore) {
	const { setSelection } = rowState.getState();
	const treeElement = useRef<HTMLElement | null>(null);

	const treeRef = useCallback((element: HTMLElement | null) => {
		treeElement.current = element;
	}, []);

	/** The row elements, read back from the tree in the order they are drawn. */
	const rowElements = useCallback(
		(): HTMLElement[] =>
			Array.from(
				treeElement.current?.querySelectorAll<HTMLElement>("[role=treeitem]") ?? [],
			),
		[],
	);

	/** The rows on screen, as nodes. */
	const visibleNodes = useCallback((): FileNode[] => {
		const rows = rowElements().filter(
			(row) => row.getAttribute("data-kind") !== "more",
		);
		return rows.map((row) => {
			const path = row.getAttribute("data-path") ?? "";
			return {
				path,
				name: baseName(path),
				isDir: row.getAttribute("data-kind") === "dir",
			};
		});
	}, [rowElements]);

	const { repairFocus, treeFocusHandlers } = useFocusRepair(rowState, rowElements);

	const clickRow = useCallback(
		(path: string, modifiers: ClickModifiers) => {
			const order = visibleNodes().map((node) => node.path);
			setSelection((current) =>
				selectionAfterClick(pruneSelection(current, order), path, modifiers, order),
			);
		},
		[visibleNodes, setSelection],
	);

	const extendTo = useCallback(
		(from: string, to: string) => {
			const order = visibleNodes().map((node) => node.path);
			setSelection((current) =>
				selectionAfterExtend(pruneSelection(current, order), from, to, order),
			);
		},
		[visibleNodes, setSelection],
	);

	/** What an action on one row applies to: the selection, or just that row. */
	const targetsFor = useCallback(
		(node: FileNode): FileNode[] => {
			const nodes = visibleNodes();
			const order = nodes.map((item) => item.path);
			// A row inside a selected folder is already covered by that folder.
			const paths = withoutNested(
				actionTargets(pruneSelection(rowState.getState().selection, order), node.path),
			);
			const byPath = new Map(nodes.map((item) => [item.path, item]));
			const resolve = (path: string): FileNode =>
				byPath.get(path) ?? { path, name: baseName(path), isDir: false };
			if (paths.length <= 1) return [paths[0] === undefined ? node : resolve(paths[0])];
			return orderedSelection({ paths, anchor: null }, order).map(resolve);
		},
		[rowState, visibleNodes],
	);

	return {
		treeRef,
		rowElements,
		visibleNodes,
		repairFocus,
		treeFocusHandlers,
		clickRow,
		extendTo,
		targetsFor,
	};
}
