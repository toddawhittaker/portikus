/**
 * Each chat's unsent message, its text and its files, held outside the
 * composer so a remount, as when its pane is split or moved, keeps it
 * (SPEC.md §10.8). Kept in memory only: a reload starts with an empty box.
 * A chat shows in one pane at a time; were it mounted twice, both would
 * share the files, and the text last typed in either would be the draft.
 */
import type { Editor, JSONContent } from "@tiptap/core";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { ComposerAttachment } from "./composerAttachments.js";

export interface ComposerDraft {
	/** The box's rich content as TipTap JSON; null when the box is empty. */
	doc: JSONContent | null;
	items: ComposerAttachment[];
	/** Files still being saved, which may finish after a remount. */
	saving: number;
	/** Attached and being saved, so a quick second paste cannot pass the cap. */
	reserved: number;
}

const drafts = new Map<string, StoreApi<ComposerDraft>>();

/** The draft of the chat in terminal `terminalId`, made empty the first time. */
export function composerDraft(
	workspaceId: string,
	terminalId: string,
): StoreApi<ComposerDraft> {
	const key = `${workspaceId}/${terminalId}`;
	let draft = drafts.get(key);
	if (!draft) {
		draft = createStore<ComposerDraft>(() => ({
			doc: null,
			items: [],
			saving: 0,
			reserved: 0,
		}));
		drafts.set(key, draft);
	}
	return draft;
}

/** Put the saved text back in a new box, formatting and all, and save it as it changes. */
export function keepDraft(editor: Editor, draft: StoreApi<ComposerDraft>): void {
	const saved = draft.getState().doc;
	// Emitted, so the box's own change handler sees the restored text.
	if (saved) editor.commands.setContent(saved, { emitUpdate: true });
	editor.on("update", () => {
		draft.setState({ doc: editor.isEmpty ? null : editor.getJSON() });
	});
}

/** Forget every draft; for tests, which reuse chat ids. */
export function forgetComposerDrafts(): void {
	drafts.clear();
}
