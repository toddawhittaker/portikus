/**
 * The composer's two pieces of bookkeeping that need no editor of their own
 * (Composer.tsx): the message on its way to the host, which ends only at the
 * host's echo (SPEC.md §10.8), and the sentence its status region says.
 */
import type { ChatModeInfo } from "@portikus/contracts";
import type { Editor } from "@tiptap/core";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import { currentPlatform } from "../platform.js";
import type { ChatMessageItem, ChatState, ChatStore } from "./chatStore.js";
import type { ComposerDraft } from "./composerDraft.js";
import { composerText } from "./composerEditor.js";
import { isShellCommand, shellCommandText } from "./shellCommand.js";

/** A message sent and not yet echoed back by the host. */
export interface Sending {
	/**
	 * The chat store it went through. A remount, as when the pane is split,
	 * attaches a new store whose replay numbers the conversation afresh.
	 */
	chat: ChatStore;
	/** `chat`'s last `seq` when it was sent; the echo comes after it. */
	seq: number;
	text: string;
	keys: string[];
	/** The newest `!` command in the conversation when it was sent. */
	shell: string;
	/** The key of the newest message the student sent before it, or "". */
	after: string;
	/** Sent through a store a remount replaced and not found in this one's replay. */
	inherited: boolean;
	/**
	 * Held to follow a fresh start's note: only its own echo ends the send,
	 * not the note's, and a failure leaves it in the box.
	 */
	fresh: boolean;
}

/**
 * How long a send carried over a remount waits for an echo: a refusal went
 * to the socket the remount closed, so none may come.
 */
const INHERITED_SEND_WAIT_MS = 30_000;

/** The newest message the student sent, as the conversation shows it. */
function newestUserMessage(state: ChatState): ChatMessageItem | null {
	for (let at = state.items.length - 1; at >= 0; at--) {
		const item = state.items[at];
		if (item?.kind === "message" && item.role === "user") return item;
	}
	return null;
}

/** The key of the newest message the student sent, or "". */
export function newestUserKey(state: ChatState): string {
	return newestUserMessage(state)?.key ?? "";
}

/**
 * Whether the conversation holds the send: its newest message, or `!`
 * command, is the send's and newer than the one newest when it was sent.
 * Keys come from the host's ids, which a replay keeps, so an older message
 * with the same text is not taken for it.
 */
function holds(state: ChatState, sending: Sending): boolean {
	const shell = isShellCommand(sending.text);
	const before = shell ? sending.shell : sending.after;
	for (let at = state.items.length - 1; at >= 0; at--) {
		const item = state.items[at];
		if (!item || item.key === before) return false;
		if (shell && item.kind === "shell")
			return item.command === shellCommandText(sending.text);
		if (!shell && item.kind === "message" && item.role === "user")
			return item.markdown === sending.text;
	}
	return false;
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
 * The send waiting for its echo, kept with the draft so a remount, as when
 * the pane is split, still waits for it. The echo empties the box, unless
 * the student has typed since, and drops the files it carried; an error
 * after it leaves the draft to send again, and `onHeldBack` tells of a
 * fresh start's.
 */
export function useSendTracking(
	store: ChatStore,
	draft: StoreApi<ComposerDraft>,
	editor: RefObject<Editor | null>,
	clearFiles: (keys: string[]) => void,
	onHeldBack: () => void,
) {
	const echoed = useStore(store, (state) => state.lastUserMessageSeq);
	const lastShell = useStore(store, newestShell);
	const lastError = useStore(store, (state) => state.lastError);
	const connection = useStore(store, (state) => state.connection);
	// The attach order puts `settings` after the history (SPEC.md §9.7).
	const replayed = useStore(store, (state) => state.loaded && state.settings !== null);
	const sending = useStore(draft, (state) => state.sending);
	const setSending = useCallback(
		(next: Sending | null) => draft.setState({ sending: next }),
		[draft],
	);

	useEffect(() => {
		if (!sending) return;
		const done = () => {
			const box = editor.current;
			if (box && composerText(box) === sending.text) box.commands.clearContent(true);
			clearFiles(sending.keys);
			setSending(null);
		};
		if (sending.chat !== store) {
			// Sent before a remount: once this store's replay is in, the send
			// is found as a newer message with its text, or waited for from here on.
			if (!replayed) return;
			const state = store.getState();
			if (holds(state, sending)) done();
			else
				setSending({
					...sending,
					chat: store,
					seq: state.lastSeq,
					shell: newestShell(state),
					after: newestUserKey(state),
					inherited: true,
				});
			return;
		}
		// A `!` command is never echoed as a message: the host accepts it by adding it.
		const ran = isShellCommand(sending.text) && lastShell !== sending.shell;
		const own =
			echoed > sending.seq &&
			(!sending.fresh ||
				newestUserMessage(store.getState())?.markdown === sending.text);
		if (own || ran) done();
		else if (lastError && lastError.seq > sending.seq) {
			// The error shows in the conversation; the draft stays to send again.
			if (sending.fresh) onHeldBack();
			setSending(null);
		}
	}, [
		echoed,
		lastShell,
		lastError,
		replayed,
		sending,
		setSending,
		clearFiles,
		store,
		editor,
		onHeldBack,
	]);

	// Its refusal may have gone to the old socket; the draft stays to send again.
	useEffect(() => {
		if (!sending?.inherited || sending.chat !== store) return;
		const timer = setTimeout(() => {
			if (draft.getState().sending === sending) setSending(null);
		}, INHERITED_SEND_WAIT_MS);
		return () => clearTimeout(timer);
	}, [sending, store, draft, setSending]);

	// A new socket may never echo a send the old one carried. Only a change
	// seen here counts: a remount keeps the send it inherited.
	const lastConnection = useRef(connection);
	useEffect(() => {
		if (lastConnection.current === connection) return;
		lastConnection.current = connection;
		if (draft.getState().sending?.chat === store) setSending(null);
	}, [connection, draft, store, setSending]);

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
