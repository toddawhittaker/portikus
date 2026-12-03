/**
 * The composer's two pieces of bookkeeping that need no editor of their own
 * (Composer.tsx): the message on its way to the host, which ends only at the
 * host's echo (SPEC.md §10.8), and the sentence its status region says.
 */
import type { ChatModeInfo } from "@portikus/contracts";
import type { Editor } from "@tiptap/core";
import { type RefObject, useCallback, useEffect, useState } from "react";
import { useStore } from "zustand";
import { currentPlatform } from "../platform.js";
import type { ChatState, ChatStore } from "./chatStore.js";
import { composerText } from "./composerEditor.js";
import { isShellCommand } from "./shellCommand.js";

/** A message sent and not yet echoed back by the host. */
export interface Sending {
	/** The store's last `seq` when it was sent; the echo comes after it. */
	seq: number;
	text: string;
	keys: string[];
	/** The newest `!` command in the conversation when it was sent. */
	shell: string;
	/**
	 * Held to follow a fresh start's note: only its own echo ends the send,
	 * not the note's, and a failure leaves it in the box.
	 */
	fresh: boolean;
}

/** The text of the newest message the student sent, as the conversation shows it. */
function newestUserText(state: ChatState): string | null {
	for (let at = state.items.length - 1; at >= 0; at--) {
		const item = state.items[at];
		if (item?.kind === "message" && item.role === "user") return item.markdown;
	}
	return null;
}

/** The key of the newest `!` command in the conversation, or "". */
export function newestShell(state: ChatState): string {
	for (let at = state.items.length - 1; at >= 0; at--) {
		const item = state.items[at];
		if (item?.kind === "shell") return item.key;
	}
	return "";
}

/**
 * The send waiting for its echo. The echo empties the box, unless the
 * student has typed since, and drops the files it carried; an error after it
 * leaves the draft to send again, and `onHeldBack` tells of a fresh start's.
 */
export function useSendTracking(
	store: ChatStore,
	editor: RefObject<Editor | null>,
	clearFiles: (keys: string[]) => void,
	onHeldBack: () => void,
) {
	const echoed = useStore(store, (state) => state.lastUserMessageSeq);
	const lastShell = useStore(store, newestShell);
	const lastError = useStore(store, (state) => state.lastError);
	const connection = useStore(store, (state) => state.connection);
	const [sending, setSending] = useState<Sending | null>(null);

	useEffect(() => {
		if (!sending) return;
		// A `!` command is never echoed as a message: the host accepts it by adding it.
		const ran = isShellCommand(sending.text) && lastShell !== sending.shell;
		const own =
			echoed > sending.seq &&
			(!sending.fresh || newestUserText(store.getState()) === sending.text);
		if (own || ran) {
			const box = editor.current;
			if (box && composerText(box) === sending.text) box.commands.clearContent(true);
			clearFiles(sending.keys);
			setSending(null);
		} else if (lastError && lastError.seq > sending.seq) {
			// The error shows in the conversation; the draft stays to send again.
			if (sending.fresh) onHeldBack();
			setSending(null);
		}
	}, [echoed, lastShell, lastError, sending, clearFiles, store, editor, onHeldBack]);

	// A new socket may never echo a send the old one carried.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when the connection changes
	useEffect(() => {
		setSending(null);
	}, [connection]);

	return { sending, setSending };
}

export const CODE_HINT = `In code, Enter adds a line. ${currentPlatform() === "mac" ? "Cmd" : "Ctrl"}+Enter sends.`;
// Said once on entering a block: the visible hint is only a description, read on focus.
const CODE_ANNOUNCED = `In a code block. ${CODE_HINT} Press Enter three times at the end to leave it.`;
const SHELL_ANNOUNCED = "Shell command mode";

/**
 * The status region's sentence: the warning mode as it comes on, entering a
 * code block or shell mode, and the files' progress. A block or mode is
 * said once as it starts and emptied as it ends, so the next one is said
 * again.
 */
export function useComposerAnnouncer(now: {
	warningMode: ChatModeInfo | null;
	inCode: boolean;
	shell: boolean;
	filesStatus: string;
}) {
	const { warningMode, inCode, shell, filesStatus } = now;
	const [announced, setAnnounced] = useState("");

	useEffect(() => {
		if (warningMode)
			setAnnounced(`${warningMode.label} is on. ${warningMode.description}`);
	}, [warningMode]);

	useEffect(() => {
		setAnnounced((said) =>
			inCode ? CODE_ANNOUNCED : said === CODE_ANNOUNCED ? "" : said,
		);
	}, [inCode]);

	useEffect(() => {
		setAnnounced((said) =>
			shell ? SHELL_ANNOUNCED : said === SHELL_ANNOUNCED ? "" : said,
		);
	}, [shell]);

	useEffect(() => {
		if (filesStatus !== "") setAnnounced(filesStatus);
	}, [filesStatus]);

	const announce = useCallback((text: string) => setAnnounced(text), []);
	return { announced, announce };
}
