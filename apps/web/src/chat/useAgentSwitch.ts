import { type CodingAgent, Terminal } from "@portikus/contracts";
import { useContext, useMemo, useRef } from "react";
import { sendJson } from "../api/request.js";
import { LayoutStoreContext } from "../layout/store.js";
import { useTerminals } from "../terminal/useTerminals.js";
import { AgentSwitchReported } from "./ComposerPickers.js";
import { dropComposerDraft } from "./composerDraft.js";
import type { ChatRestart } from "./useChatSession.js";

/**
 * Swap the other agent into this chat (SPEC.md §10.8). An empty chat is
 * replaced by a new chat of the other agent, through the same create and
 * close a New chat uses: with nothing said yet, nothing is lost. A chat with
 * history keeps its tab: the API swaps its agent in place, handing over the
 * conversation, and the chat reconnects to the new agent as soon as it
 * listens. Null outside a work area.
 */
export function useAgentSwitch(
	workspaceId: string,
	projectId: string,
	terminalId: string,
	empty: boolean,
	restart: ChatRestart,
): ((agent: CodingAgent) => Promise<void>) | null {
	const layout = useContext(LayoutStoreContext);
	// The work area polls the list; this only creates, changes and closes.
	const terminals = useTerminals(workspaceId, projectId, false);
	// Read through a ref so the swap keeps its identity, and the composer is not drawn again, as the list changes.
	const terminalsNow = useRef(terminals);
	terminalsNow.current = terminals;
	return useMemo(() => {
		if (layout === null) return null;
		if (!empty) {
			return async (agent: CodingAgent) => {
				// The old host can go before the API answers.
				restart.expectRestart();
				try {
					await sendJson(
						Terminal,
						`/workspaces/${workspaceId}/terminals/${terminalId}`,
						{ agent },
						"PATCH",
					);
				} catch (error) {
					// A refused swap leaves the host in place.
					restart.endRestart();
					throw error;
				}
				// The left pane and a reload follow the tab's new agent.
				terminalsNow.current.refetch();
			};
		}
		return async (agent: CodingAgent) => {
			// A failed create is the hook's toast; this chat stays, and says no more.
			const created = await terminalsNow.current
				.create({ kind: "chat", agent })
				.catch(() => Promise.reject(new AgentSwitchReported()));
			layout.getState().replaceLeaf(terminalId, created.id);
			layout.getState().setFocused(created.id);
			void terminalsNow.current
				.close(terminalId)
				.then(() => dropComposerDraft(workspaceId, terminalId))
				.catch(() => {});
			terminalsNow.current.refetch();
		};
	}, [layout, empty, workspaceId, terminalId, restart]);
}
