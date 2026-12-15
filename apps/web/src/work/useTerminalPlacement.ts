/**
 * Creating a terminal and placing its pane in the work area's layout: a new
 * tab, a split, or the place of an ended pane (SPEC.md §9.3, §10.2, §10.8).
 */
import type { CodingAgent, Terminal } from "@portikus/contracts";
import { dropComposerDraft } from "../chat/composerDraft.js";
import type { LayoutStore } from "../layout/store.js";
import type { SplitDirection } from "../layout/tree.js";
import type { Terminals } from "../terminal/useTerminals.js";
import { type Launch, launchInit } from "./LauncherItems.js";

export function useTerminalPlacement(
	workspaceId: string,
	store: LayoutStore,
	terminals: Terminals,
	byId: ReadonlyMap<string, Terminal>,
) {
	// Place the new terminal before the list is refetched, so no reconcile ever
	// sees a terminal that has no pane yet and gives it a tab of its own.
	async function createAndPlace(
		place: (created: Terminal) => void,
		init?: Parameters<Terminals["create"]>[0],
	) {
		let created: Terminal | null;
		try {
			created = await terminals.create(init);
		} catch {
			created = null;
		}
		if (!created) return;
		place(created);
		terminals.refetch();
	}

	/** A new tab, with the keyboard in that terminal's pane (SPEC.md §10.2). */
	function placeFocusedTab(created: Terminal) {
		store.getState().addTab(created.id);
		store.getState().setFocused(created.id);
	}

	async function openTerminalTab() {
		await createAndPlace(placeFocusedTab);
	}

	async function openTab(launch: Launch) {
		await createAndPlace(placeFocusedTab, launchInit(launch));
	}

	/** The new pane takes the keyboard; a chat's composer then focuses itself. */
	async function split(terminalId: string, direction: SplitDirection, launch: Launch) {
		await createAndPlace((created) => {
			store.getState().splitLeaf(terminalId, direction, created.id);
			store.getState().setFocused(created.id);
		}, launchInit(launch));
	}

	/**
	 * An ended chat goes on in a new chat of the same agent in its place; the
	 * ended record is then closed, as the new one carries its session (SPEC.md §10.8).
	 */
	async function resume(terminalId: string) {
		await createAndPlace(
			(created) => {
				store.getState().replaceLeaf(terminalId, created.id);
				store.getState().setFocused(created.id);
				closeTerminal(terminalId);
			},
			{ kind: "chat", agent: chatAgentOf(terminalId), resumeChatOf: terminalId },
		);
	}

	/** A fresh chat in an ended chat's place; the ended record stays in the history. */
	async function newChat(terminalId: string) {
		await createAndPlace(
			(created) => {
				store.getState().replaceLeaf(terminalId, created.id);
				store.getState().setFocused(created.id);
				dropComposerDraft(workspaceId, terminalId);
			},
			{ kind: "chat", agent: chatAgentOf(terminalId) },
		);
	}

	/** The agent an ended chat ran, which its resume or new chat runs too. */
	function chatAgentOf(terminalId: string): CodingAgent {
		return byId.get(terminalId)?.agent === "codex" ? "codex" : "claude";
	}

	async function replace(terminalId: string) {
		await createAndPlace((created) => {
			store.getState().replaceLeaf(terminalId, created.id);
			// The button the student clicked is gone with the ended pane, so
			// the keyboard would land on nothing. Make the new terminal the
			// focused one and its pane takes the keyboard.
			store.getState().setFocused(created.id);
			dropComposerDraft(workspaceId, terminalId);
		});
	}

	/**
	 * Delete the terminal and let the refreshed list remove the pane. The pane
	 * may stay for one round trip; a failure shows a toast and keeps the
	 * chat's unsent draft.
	 */
	function closeTerminal(terminalId: string) {
		void terminals
			.close(terminalId)
			.then(() => dropComposerDraft(workspaceId, terminalId))
			.catch(() => {});
	}

	return { openTerminalTab, openTab, split, resume, newChat, replace, closeTerminal };
}
