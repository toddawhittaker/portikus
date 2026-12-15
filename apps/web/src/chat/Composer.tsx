/**
 * The chat's message box (SPEC.md §8.3, §10.8): a growing Markdown editor
 * (composerEditor.ts), attached files, the settings pickers, the microphone
 * and Send. Enter sends, Shift+Enter starts a line; while a turn runs, Stop
 * sits beside Send, a message sent then reaches the agent at its next step, and
 * Escape stops the turn. Up on the box's first line and Down on its last go
 * back and forward through the messages sent in this chat, as a shell does
 * (composerHistory.ts). A paste of more than LONG_PASTE_LINES lines is
 * attached as a text file instead of filling the box. Dictation is typed
 * into the box and never sent on its own (SPEC.md §25.10). The draft is
 * cleared only when the host echoes the message back, so a send it refuses
 * leaves the text and files in place to try again. The draft is kept per
 * chat outside the box (composerDraft.ts), so splitting or moving the pane,
 * which remounts it, keeps the text and files. `/` at the start lists
 * slash commands and skills, `$` lists skills alone in a Codex chat, and `@`
 * lists project files (ComposerCommandMenu.tsx). `/model`, `/effort`,
 * `/permissions` and `/mcp` open their place in Chat options for either
 * agent, chosen from the list or sent as typed, and so does `/btw` with
 * the side pane (SPEC.md §10.2). Every sentence names the chat's own agent.
 * While the text starts with `!` it is a shell command: the box wears a
 * "Shell" label and monospace text, says so once, and opens neither menu.
 * A send into a cold chat with a saved automatic note asks first whether it
 * goes to a fresh chat from the note (ColdSendChoice.tsx).
 */
import {
	type ChatModeInfo,
	CODING_AGENT_LABEL,
	type CodingAgent,
	MAX_CHAT_TEXT_CHARS,
} from "@portikus/contracts";
import { Icon, IconButton } from "@portikus/ui";
import type { Editor } from "@tiptap/core";
import {
	type DragEvent,
	type FormEvent,
	memo,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useStore } from "zustand";
import { registerAgentDropTarget } from "../agents/agentDropTargets.js";
import { agentTabName, CODING_AGENT_NAME } from "../agents/codingAgentName.js";
import { endsVoiceShortcut, isVoiceShortcut } from "../voice/shortcut.js";
import { stop as stopReading } from "../voice/speak.js";
import { useSpeechInput } from "../voice/useSpeechInput.js";
import { VoiceButton } from "../voice/VoiceButton.js";
import { ColdSendChoice, useColdSendNote } from "./ColdSendChoice.js";
import { ComposerChips } from "./ComposerChips.js";
import {
	ComposerCommandMenu,
	controlFor,
	optionId,
	selectCommands,
	sideQuestion,
	useComposerMenu,
} from "./ComposerCommandMenu.js";
import {
	type ComposerControl,
	ComposerPickers,
	type ComposerPickersHandle,
} from "./ComposerPickers.js";
import { type ChatState, type ChatStore, sideOffered } from "./chatStore.js";
import { lineText, useComposerAttachments } from "./composerAttachments.js";
import { composerDraft } from "./composerDraft.js";
import {
	type ComposerMenu,
	type ComposerMenuKind,
	chooseFromMenu,
	clearMenuText,
	composerText,
	createComposerEditor,
	forgetLongPaste,
	inCodeBlock,
	inShellMode,
	insertAtCursor,
	insertPlainText,
	isBlank,
	refreshComposer,
	setMenuAria,
	showInterim,
} from "./composerEditor.js";
import { useComposerHistory } from "./composerHistory.js";
import {
	CODE_HINT,
	newestShell,
	useComposerAnnouncer,
	useSendTracking,
} from "./composerSending.js";
import { modeOf } from "./models.js";
import type { ReadAloud } from "./readAloud.js";
import { isShellCommand } from "./shellCommand.js";
import "./composer.css";

const NOT_SENT = "Your message was not sent because the chat is not connected.";

export const SIDE_TEXT_ONLY =
	"Side questions are text only. Remove the attached files, then ask again.";
export const HELD_BACK =
	"The fresh chat did not start, so your message was not sent. It is still here, and the conversation says why.";
const COUNT = new Intl.NumberFormat();
const tooLong = (length: number) =>
	`Your message was not sent because it is ${COUNT.format(length)} characters long, over the limit of ${COUNT.format(MAX_CHAT_TEXT_CHARS)}. Shorten it and send again.`;
const VOICE_HINT =
	"Hold Space on this button, or Alt+Shift+M in the message box, to talk.";
const placeholder = (agent: CodingAgent) =>
	`Message ${CODING_AGENT_NAME[agent]}, or paste or drop images`;
/** The placeholder's advice, said on focus: a combobox may not carry aria-placeholder. */
const tips = (agent: CodingAgent) =>
	agent === "codex"
		? "Type / for commands, $ for skills or @ for files. Paste or drop images to attach them."
		: "Type / for commands or @ for files. Paste or drop images to attach them.";
const KEY_HINT =
	"Enter sends, Shift+Enter adds a line, Up and Down step through your sent messages.";
/** The first Escape closes an open options panel, so the hint says so. */
const escapeHint = (optionsOpen: boolean) =>
	optionsOpen ? "Esc closes Chat options, then stops it." : "Esc stops it.";
const runningHint = (name: string, optionsOpen: boolean) =>
	`Enter sends without stopping ${name}. ${escapeHint(optionsOpen)}`;
const shellRunningHint = (optionsOpen: boolean) =>
	`The command is running. ${escapeHint(optionsOpen)}`;
const SAVING = "Wait for the files to finish saving.";
const sendingText = (name: string) => `Wait for your last message to reach ${name}.`;
const NOTHING_TO_SEND = "Type a message or attach a file first.";
const shellHint = (name: string) =>
	`Shell command. Enter runs it in the project folder, and ${name} sees the output with your next message.`;
const PASTED_NAME = "pasted-text.txt";

/** The line under the box that fits what the box is doing now. */
function footHint(now: {
	name: string;
	shell: boolean;
	inCode: boolean;
	shellRunning: boolean;
	turnRunning: boolean;
	optionsOpen: boolean;
}): string {
	if (now.shell) return shellHint(now.name);
	if (now.inCode) return CODE_HINT;
	if (now.shellRunning) return shellRunningHint(now.optionsOpen);
	return now.turnRunning ? runningHint(now.name, now.optionsOpen) : KEY_HINT;
}

/** What ChatView asks of the box. */
export interface ComposerHandle {
	/** Put the keyboard in the box without scrolling. */
	focus: () => void;
	/** Put a starter's text in an empty box; a draft already typed is kept, never replaced. */
	fill: (text: string) => void;
}

export interface ComposerProps {
	store: ChatStore;
	readAloud: ReadAloud;
	workspaceId: string;
	projectId: string;
	terminalId: string;
	/** Put the other agent in this chat's place (ComposerPickers.tsx). */
	onSwitchAgent?: (agent: CodingAgent) => Promise<void>;
	/** Open the side pane and ask it the question, if any; returns why it was refused, or null. */
	onSide?: (question: string) => string | null;
	handle?: RefObject<ComposerHandle | null>;
}

/** The permission mode in force when it is one that warns, else null. */
function selectWarningMode(state: ChatState): ChatModeInfo | null {
	const mode = state.settings ? modeOf(state.modes, state.settings.mode) : undefined;
	return mode?.warning ? mode : null;
}

/** The chat view draws on every streamed word; the box, with its own subscriptions, need not. */
export const Composer = memo(ComposerBox);

function ComposerBox({
	store,
	readAloud,
	workspaceId,
	projectId,
	terminalId,
	onSwitchAgent,
	onSide,
	handle,
}: ComposerProps) {
	const ids = useId();
	const agent = useStore(store, (state) => state.settings?.agent ?? "claude");
	const name = CODING_AGENT_LABEL[agent];
	const warningMode = useStore(store, selectWarningMode);
	const turnRunning = useStore(store, (state) => state.currentTurnId !== null);
	const shellRunning = useStore(store, (state) =>
		state.items.some((item) => item.kind === "shell" && item.state === "running"),
	);
	/** Something Stop can end: a turn, or a `!` command the host is running. */
	const running = turnRunning || shellRunning;
	const commands = useStore(store, selectCommands);
	const sideOn = useStore(store, sideOffered);
	const coldNote = useColdSendNote(store);
	/** A send held while the student chooses where it goes (ColdSendChoice.tsx). */
	const [choosing, setChoosing] = useState(false);
	const [error, setError] = useState("");
	const [dragging, setDragging] = useState(false);
	const [inCode, setInCode] = useState(false);
	const [shell, setShell] = useState(false);
	const [blank, setBlank] = useState(true);
	const [menu, setMenu] = useState<ComposerMenu | null>(null);
	/** The menu's list shows only while the box holds focus. */
	const [focused, setFocused] = useState(false);
	const menuModel = useComposerMenu(menu, commands, workspaceId, projectId);
	const listId = `${ids}-menu`;
	// A list that changes under the student starts unchosen again.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset when the menu changes
	useEffect(() => {
		arrowed.current = false;
	}, [menu]);
	const listShown = menu !== null && focused && menuModel.options.length > 0;
	const activeOption = optionId(listId, menuModel.active);
	const host = useRef<HTMLDivElement | null>(null);
	const editor = useRef<Editor | null>(null);
	const picker = useRef<HTMLInputElement | null>(null);
	const pickers = useRef<ComposerPickersHandle | null>(null);
	const history = useComposerHistory(store);
	/** Stop holds the keyboard; when it goes with the turn, the box takes it (SPEC.md §25.8). */
	const stopFocused = useRef(false);
	const [optionsOpen, setOptionsOpen] = useState(false);
	const [mcpOpen, setMcpOpen] = useState(false);
	// The editor's key handler is set up once, so it reads the panel's state through a ref.
	const optionsOpenNow = useRef(optionsOpen);
	optionsOpenNow.current = optionsOpen;
	/** A picker's menu is open; the pickers report it, and Escape and the arrows are the menu's. */
	const pickerMenuOpen = useRef(false);
	/** The MCP list belongs to the options panel, so it closes with it. */
	const changeOptionsOpen = useCallback((open: boolean) => {
		setOptionsOpen(open);
		if (!open) setMcpOpen(false);
	}, []);
	/** The student has moved through the open menu's list with the arrow keys. */
	const arrowed = useRef(false);
	/** Long pastes so far, so each gets its own file and chip name. */
	const pastes = useRef(0);
	/** The last long paste's chip, to take back if the same text is pasted again at once. */
	const lastLongPaste = useRef<Promise<string[]> | null>(null);
	const files = useComposerAttachments(workspaceId, projectId, terminalId);
	const draft = composerDraft(workspaceId, terminalId);
	const clearFiles = files.clear;
	const addFiles = files.add;
	// The preview's pick mode can send files here as a drop on the chat would.
	useEffect(
		() =>
			registerAgentDropTarget({
				terminalId,
				label: agentTabName(agent, "chat"),
				deliver: async (dropped) => (await addFiles(dropped)).length > 0,
			}),
		[terminalId, agent, addFiles],
	);
	// The editor is made once; it reads the agent through here as it draws.
	const agentNow = useRef(agent);
	agentNow.current = agent;

	const heldBack = useCallback(() => setError(HELD_BACK), []);
	const { sending, setSending } = useSendTracking(store, editor, clearFiles, heldBack);
	const { announced, announce } = useComposerAnnouncer({
		warningMode,
		inCode,
		shell,
		filesStatus: files.status,
	});

	// The host names the agent after the editor is made; its label and placeholder follow.
	// biome-ignore lint/correctness/useExhaustiveDependencies: redraws when the agent changes
	useEffect(() => {
		if (editor.current) refreshComposer(editor.current);
	}, [agent]);

	useLayoutEffect(() => {
		if (running || !stopFocused.current) return;
		stopFocused.current = false;
		const lost =
			document.activeElement === null || document.activeElement === document.body;
		if (lost) editor.current?.view.dom.focus({ preventScroll: true });
	}, [running]);

	// The box is the menu's combobox: it says whether the list is shown and which option is current.
	useEffect(() => {
		if (editor.current)
			setMenuAria(editor.current, {
				controls: listShown ? listId : null,
				active: activeOption,
			});
	}, [listShown, listId, activeOption]);

	const speech = useSpeechInput((words) => {
		if (editor.current) insertAtCursor(editor.current, words);
	});
	const stopSpeech = speech.stop;

	useEffect(() => {
		if (editor.current) showInterim(editor.current, speech.interim);
	}, [speech.interim]);

	function submit(event?: FormEvent, to: "ask" | "here" | "fresh" = "ask") {
		event?.preventDefault();
		if (files.saving > 0 || sending) return;
		const text = editor.current ? composerText(editor.current) : "";
		if (text.trim() === "" && files.items.length === 0) return;
		if (handledHere(text)) return;
		if (text.length > MAX_CHAT_TEXT_CHARS) {
			setError(tooLong(text.length));
			return;
		}
		const attachments = files.items.map((item) => ({ path: item.path }));
		// Into a cold chat with a saved note, the student first chooses where it goes.
		const askable = coldNote !== null && text.trim() !== "" && !isShellCommand(text);
		if (to === "ask" && askable) {
			setChoosing(true);
			return;
		}
		setChoosing(false);
		const seq = store.getState().lastSeq;
		const sent =
			to === "fresh" && coldNote
				? store.getState().startFreshFromNote(coldNote.id, { text, attachments })
				: store.getState().send(text, attachments);
		if (!sent) {
			setError(NOT_SENT);
			return;
		}
		stopSpeech();
		stopReading();
		// The file just sent must not be deleted by a quick repeat of its paste.
		if (editor.current) forgetLongPaste(editor.current);
		lastLongPaste.current = null;
		setError("");
		if (editor.current) history.sent(editor.current, text);
		setSending({
			seq,
			text,
			keys: files.items.map((item) => item.key),
			shell: newestShell(store.getState()),
			fresh: to === "fresh" && coldNote !== null,
		});
	}

	/**
	 * A command the web does itself: `/btw`, bare or with a question, goes to
	 * the side pane, and `/model` and its kind, sent bare, open their place
	 * here. Neither reaches the agent.
	 */
	function handledHere(text: string): boolean {
		const box = editor.current;
		if (!box) return false;
		const question = sideOn && onSide ? sideQuestion(text) : null;
		if (question !== null && onSide) {
			// Side questions are text only (SPEC.md §10.2); nothing is sent.
			if (files.items.length > 0) {
				setError(SIDE_TEXT_ONLY);
				return true;
			}
			const refused = onSide(question);
			setError(refused ?? "");
			if (refused === null) box.commands.clearContent(true);
			return true;
		}
		const control = controlFor(text.trim());
		if (!control || !openControl(control)) return false;
		box.commands.clearContent(true);
		return true;
	}

	function addLongPaste(text: string, lines: number) {
		pastes.current += 1;
		const name =
			pastes.current === 1 ? PASTED_NAME : `pasted-text-${pastes.current}.txt`;
		lastLongPaste.current = files.add(
			[new File([text], name, { type: "text/plain" })],
			{ lines, text },
		);
	}

	/**
	 * Put a long paste's text in the box at the cursor and delete its file.
	 * Refused once a message that names the file is on its way: the file stays.
	 */
	function insertInline(key: string) {
		const item = files.items.find((entry) => entry.key === key);
		const box = editor.current;
		if (!item || item.text === null || item.lines === null || !box || sending) return;
		insertPlainText(box.view, item.text);
		files.discard(key, `Inserted ${lineText(item.lines)} as text.`);
		box.view.focus();
	}

	/** The same long text pasted again at once: the editor has put it inline, so its chip goes. */
	function repaste(lines: number) {
		const chip = lastLongPaste.current;
		lastLongPaste.current = null;
		void chip?.then((keys) => {
			for (const key of keys) files.discard(key, `Pasted ${lineText(lines)} inline.`);
		});
	}

	function addPasted(pasted: File[]) {
		void files.add(
			pasted.map((file) =>
				file.name
					? file
					: new File([file], `pasted.${file.type.split("/")[1] ?? "png"}`, {
							type: file.type,
						}),
			),
		);
	}

	/** A menu opened or changed, or the menu of kind `closed` shut. */
	function onMenu(next: ComposerMenu | null, closed?: ComposerMenuKind) {
		if (history.recalling.current && next) return;
		setMenu((now) => next ?? (now?.kind === closed ? null : now));
	}

	/** Put the menu's option in the box, or for a terminal-only command, point the way. */
	function choose(index: number) {
		const option = menuModel.options[index];
		const box = editor.current;
		if (!option || !box || !menu) return;
		if (option.side && onSide) {
			clearMenuText(box, menu);
			onSide("");
			return;
		}
		if (option.insert !== null) {
			chooseFromMenu(box, menu, option.insert);
			return;
		}
		if (!option.control || !openControl(option.control)) {
			announce(`${option.label} works only in the terminal, so it is not sent.`);
			return;
		}
		// The control does the command's job here: the typed command goes.
		clearMenuText(box, menu);
	}

	/** Open a Chat options control with the keyboard on it; false when it is not there yet. */
	function openControl(control: ComposerControl): boolean {
		return pickers.current?.open(control) ?? false;
	}

	/**
	 * Keys while a menu is open: arrows move and Enter chooses. Tab chooses only
	 * once the arrows have picked an option; otherwise the menu closes and Tab
	 * moves on, so "email me@" and Tab never inserts a file. Escape the editor handles.
	 */
	function onMenuKey(event: KeyboardEvent): boolean {
		if (!listShown) return false;
		if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			arrowed.current = true;
			menuModel.move(event.key === "ArrowDown" ? 1 : -1);
			return true;
		}
		if (event.key === "Tab" && !arrowed.current) {
			setMenu(null);
			return false;
		}
		if (event.key === "Enter" || event.key === "Tab") {
			event.preventDefault();
			choose(menuModel.active);
			return true;
		}
		return false;
	}

	function onKeyDown(event: KeyboardEvent): boolean {
		const plain = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
		// Escape closes the options panel before it stops the agent.
		if (
			plain &&
			event.key === "Escape" &&
			optionsOpenNow.current &&
			!pickerMenuOpen.current &&
			menu === null
		) {
			event.preventDefault();
			changeOptionsOpen(false);
			return true;
		}
		if (
			plain &&
			event.key === "Escape" &&
			running &&
			!pickerMenuOpen.current &&
			menu === null
		) {
			event.preventDefault();
			store.getState().interrupt();
			return true;
		}
		const box = editor.current;
		const arrow =
			event.key === "ArrowUp" ? "up" : event.key === "ArrowDown" ? "down" : null;
		// An open menu keeps the arrows: its list moves, the history stays.
		if (
			plain &&
			arrow &&
			box &&
			!event.isComposing &&
			menu === null &&
			!pickerMenuOpen.current
		) {
			if (history.recall(box, arrow, sending?.text ?? null)) {
				event.preventDefault();
				return true;
			}
		}
		if (!isVoiceShortcut(event)) return false;
		event.preventDefault();
		if (!event.repeat) speech.start();
		return true;
	}

	function onKeyUp(event: KeyboardEvent) {
		if (speech.state === "listening" && endsVoiceShortcut(event)) stopSpeech();
	}

	// The editor lives outside React; it reaches this render's handlers through here.
	const handlers = useRef({
		submit,
		addPasted,
		addLongPaste,
		repaste,
		onKeyDown,
		onKeyUp,
		onMenu,
		onMenuKey,
	});
	handlers.current = {
		submit,
		addPasted,
		addLongPaste,
		repaste,
		onKeyDown,
		onKeyUp,
		onMenu,
		onMenuKey,
	};

	useLayoutEffect(() => {
		const element = host.current;
		if (!element) return;
		const made = createComposerEditor({
			element,
			attributes: () => ({
				id: `${ids}-text`,
				// A combobox, for the `/` and `@` menus (SPEC.md §25.8).
				role: "combobox",
				"aria-autocomplete": "list",
				"aria-label": `Message ${CODING_AGENT_NAME[agentNow.current]}`,
				// The tips, then the key hint or the bypass warning in its place.
				"aria-describedby": `${ids}-tips ${ids}-hint ${ids}-bypass`,
				class: "pk-composer-text",
				"data-testid": "chat-composer-input",
			}),
			placeholder: () => placeholder(agentNow.current),
			skills: () => agentNow.current === "codex",
			onSend: () => handlers.current.submit(),
			onFiles: (pasted) => handlers.current.addPasted(pasted),
			onLongPaste: (text, lines) => handlers.current.addLongPaste(text, lines),
			onRepaste: (lines) => handlers.current.repaste(lines),
			onKeyDown: (event) => handlers.current.onKeyDown(event),
			onKeyUp: (event) => handlers.current.onKeyUp(event),
			onChange: (changed) => {
				setInCode(inCodeBlock(changed));
				setShell(inShellMode(changed));
				setBlank(isBlank(changed));
			},
			onMenu: (next, closed) => handlers.current.onMenu(next, closed),
			onMenuKey: (event) => handlers.current.onMenuKey(event),
		});
		editor.current = made;
		// The draft from before a remount comes back as it was, formatting and all.
		const saved = draft.getState().doc;
		if (saved) made.commands.setContent(saved, { emitUpdate: true });
		made.on("update", () => {
			draft.setState({ doc: made.isEmpty ? null : made.getJSON() });
		});
		made.on("focus", () => setFocused(true));
		made.on("blur", () => setFocused(false));
		return () => {
			editor.current = null;
			made.destroy();
		};
	}, [ids, draft]);

	const focusText = useCallback(() => editor.current?.view.focus(), []);

	useImperativeHandle(handle, () => ({
		// Focus never scrolls: only the conversation scrolls, and only by its own rules.
		focus: () => editor.current?.view.dom.focus({ preventScroll: true }),
		fill: (text) => {
			const box = editor.current;
			if (!box) return;
			if (!box.isEmpty) {
				box.view.focus();
				return;
			}
			box
				.chain()
				.setContent({
					type: "doc",
					content: [{ type: "paragraph", content: [{ type: "text", text }] }],
				})
				.focus("end", { scrollIntoView: false })
				.run();
			// TipTap focuses on the next frame; the student's next key should land now.
			box.view.focus();
		},
	}));

	function hasFiles(event: DragEvent): boolean {
		return event.dataTransfer.types.includes("Files");
	}

	const waitReason =
		files.saving > 0
			? SAVING
			: sending !== null
				? sendingText(name)
				: blank && files.items.length === 0
					? NOTHING_TO_SEND
					: "";

	return (
		<>
			{choosing && coldNote ? (
				<ColdSendChoice
					onFresh={() => submit(undefined, "fresh")}
					onHere={() => submit(undefined, "here")}
					onClose={() => {
						setChoosing(false);
						editor.current?.view.focus();
					}}
				/>
			) : null}
			<form
				className={`pk-composer ${dragging ? "is-dragging" : ""} ${shell ? "is-shell" : ""}`}
				data-testid="chat-composer"
				onSubmit={submit}
				onDragOver={(event) => {
					if (!hasFiles(event)) return;
					event.preventDefault();
					event.dataTransfer.dropEffect = "copy";
					setDragging(true);
				}}
				onDragLeave={(event) => {
					const next = event.relatedTarget;
					if (next instanceof Node && event.currentTarget.contains(next)) return;
					setDragging(false);
				}}
				onDrop={(event) => {
					setDragging(false);
					if (!hasFiles(event)) return;
					event.preventDefault();
					// The list empties once the handler returns.
					void files.add(Array.from(event.dataTransfer.files));
				}}
			>
				<ComposerChips
					items={files.items}
					saving={files.saving}
					onRemove={files.remove}
					onInsert={sending ? undefined : insertInline}
					onEmptied={focusText}
				/>
				<ComposerCommandMenu
					listId={listId}
					menu={menu}
					model={menuModel}
					shown={focused}
					onChoose={choose}
				/>
				<div className="pk-composer-line">
					{/* Spoken by the status line and the hint; the label is for the eye. */}
					{shell ? (
						<span
							className="pk-composer-shell"
							aria-hidden="true"
							data-testid="chat-composer-shell"
						>
							Shell
						</span>
					) : null}
					<div ref={host} className="pk-composer-field" />
				</div>
				<div className="pk-composer-bar">
					<div className="pk-composer-tools">
						<input
							ref={picker}
							type="file"
							multiple={true}
							hidden={true}
							data-testid="chat-composer-file"
							onChange={(event) => {
								void files.add(Array.from(event.target.files ?? []));
								// The same file can be chosen again.
								event.target.value = "";
							}}
						/>
						<IconButton
							icon="plus"
							size="sm"
							label="Attach files"
							data-testid="chat-composer-attach"
							onClick={() => picker.current?.click()}
						/>
					</div>
					<ComposerPickers
						store={store}
						warningId={`${ids}-bypass`}
						onSet={(next) => store.getState().set(next)}
						onAnnounce={announce}
						readAloud={readAloud}
						open={optionsOpen}
						onOpenChange={changeOptionsOpen}
						mcpOpen={mcpOpen}
						onMcpOpenChange={setMcpOpen}
						onMenuOpenChange={(menuOpen) => {
							pickerMenuOpen.current = menuOpen;
						}}
						onSwitchAgent={onSwitchAgent}
						handle={pickers}
					/>
					<div className="pk-composer-actions">
						{sideOn && onSide ? (
							<IconButton
								icon="messages"
								size="sm"
								label="Side question"
								data-testid="side-open"
								// What a bare /btw does, for a student who does not know the command.
								onClick={() => onSide("")}
							/>
						) : null}
						<VoiceButton
							testId={`chat-voice-${terminalId}`}
							statusTestId={`chat-voice-status-${terminalId}`}
							label="Hold to talk"
							hint={VOICE_HINT}
							voice={speech}
							focusTarget={focusText}
						/>
						{running ? (
							<IconButton
								icon="stop"
								label="Stop"
								variant="secondary"
								className="pk-composer-send pk-composer-stop"
								data-testid="chat-composer-stop"
								onFocus={() => {
									stopFocused.current = true;
								}}
								onBlur={(event) => {
									// A blur from being removed leaves the flag for the effect above.
									if (event.currentTarget.isConnected) stopFocused.current = false;
								}}
								onClick={() => store.getState().interrupt()}
							/>
						) : null}
						<IconButton
							type="submit"
							icon="arrow-up"
							label="Send"
							shortcut={["Enter"]}
							className="pk-composer-send is-send"
							data-testid="chat-composer-send"
							// Stays focusable while it waits, and says why (SPEC.md §25.8).
							aria-disabled={waitReason !== "" || undefined}
							aria-describedby={waitReason !== "" ? `${ids}-wait` : undefined}
						/>
					</div>
					{waitReason !== "" ? (
						<span id={`${ids}-wait`} hidden={true}>
							{waitReason}
						</span>
					) : null}
				</div>
				{speech.state !== "listening" && speech.message !== "" ? (
					<p className="pk-composer-note" aria-hidden="true">
						{speech.message}
					</p>
				) : null}
				<p
					className="pk-chat-card-error"
					role="alert"
					data-testid="chat-composer-error"
				>
					{error || files.refusal}
				</p>
			</form>
			{/* One line kept below the box, so the warning never moves the box when it appears. */}
			{warningMode ? (
				<p
					id={`${ids}-bypass`}
					className="pk-composer-foot is-warning"
					data-testid="chat-bypass-warning"
				>
					<Icon name="alert" size="sm" />
					{warningMode.description}
				</p>
			) : (
				<p
					id={`${ids}-hint`}
					className="pk-composer-foot"
					data-testid="chat-composer-hint"
				>
					{footHint({ name, shell, inCode, shellRunning, turnRunning, optionsOpen })}
				</p>
			)}
			<span id={`${ids}-tips`} hidden={true}>
				{tips(agent)}
			</span>
			<p
				className="sr-only"
				role="status"
				aria-live="polite"
				data-testid="chat-composer-status"
			>
				{announced}
			</p>
		</>
	);
}
