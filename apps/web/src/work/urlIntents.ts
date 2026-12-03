/**
 * What the URL asks the work area to open or select: a file and line, a
 * preview port, or a terminal's tab (SPEC.md §8.2, §14.6, §14.9).
 */
import type { Terminal } from "@portikus/contracts";
import { useEffect, useRef } from "react";
import { requestToolReveal } from "../chat/revealTool.js";
import type { LayoutStore } from "../layout/store.js";
import { tabOfPane } from "../layout/tree.js";

export interface UrlIntents {
	/** A file the URL asked to open, and the line to jump to. */
	openPath?: string;
	openLine?: number;
	/** A port the URL asked to preview. */
	openPreviewPort?: number;
	/**
	 * The file or preview the URL named is open; the route clears the
	 * instruction from the URL, so a reload does not reopen a tab the student
	 * has since closed.
	 */
	onOpenedFromUrl?: () => void;
	/** A terminal whose tab the URL asked to select, from the project list. */
	selectTerminalId?: string;
	/** In that terminal's chat, the tool row to show. */
	revealToolId?: string;
	/** The selection above is done; the route clears it from the URL. */
	onSelectedFromUrl?: () => void;
}

export function useUrlIntents(
	store: LayoutStore,
	/** The saved layout is in. */
	loaded: boolean,
	terminals: { terminals: Terminal[]; loaded: boolean },
	{
		openPath,
		openLine,
		openPreviewPort,
		onOpenedFromUrl,
		selectTerminalId,
		revealToolId,
		onSelectedFromUrl,
	}: UrlIntents,
) {
	const onOpenedRef = useRef(onOpenedFromUrl);
	onOpenedRef.current = onOpenedFromUrl;
	// A file the URL named opens once the saved layout is in, because loading
	// it would otherwise replace the tab this just opened.
	useEffect(() => {
		if (!loaded || !openPath) return;
		store.getState().openFile(openPath, { line: openLine });
		onOpenedRef.current?.();
	}, [loaded, openPath, openLine, store]);

	// A preview the URL named opens once the saved layout is in, for the same
	// reason a file does.
	useEffect(() => {
		if (!loaded || openPreviewPort === undefined) return;
		store.getState().openPreview(openPreviewPort);
		onOpenedRef.current?.();
	}, [loaded, openPreviewPort, store]);

	const onSelectedFromUrlRef = useRef(onSelectedFromUrl);
	onSelectedFromUrlRef.current = onSelectedFromUrl;
	// A tab the URL named is selected once both lists are in, after the
	// work area's reconcile has given every terminal its pane. The parameters
	// are then cleared, so following the same link again selects the tab again.
	const selectKind = selectTerminalId
		? terminals.terminals.find((one) => one.id === selectTerminalId)?.kind
		: undefined;
	useEffect(() => {
		if (!selectTerminalId || !loaded || !terminals.loaded) return;
		const tabId = tabOfPane(store.getState().layout, selectTerminalId);
		if (tabId) {
			store.getState().setActive(tabId);
			store.getState().setFocused(selectTerminalId);
			if (revealToolId && selectKind === "chat") {
				requestToolReveal(selectTerminalId, revealToolId);
			}
		}
		onSelectedFromUrlRef.current?.();
	}, [selectTerminalId, revealToolId, selectKind, loaded, terminals.loaded, store]);
}
