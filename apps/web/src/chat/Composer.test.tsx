import {
	EDITOR_SETTINGS_DEFAULTS,
	MAX_CHAT_ATTACHMENTS,
	MAX_CHAT_IMAGE_BYTES,
} from "@portikus/contracts";
import { ToastProvider } from "@portikus/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	createEvent,
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import type { TiptapEditorHTMLElement } from "@tiptap/core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useAgentDropTargets } from "../agents/agentDropTargets.js";
import { resetSpeechSupport } from "../voice/useSpeechInput.js";
import { Composer, type ComposerHandle, SIDE_TEXT_ONLY } from "./Composer.js";
import { type ChatStore, createChatStore } from "./chatStore.js";
import { forgetComposerDrafts } from "./composerDraft.js";
import { boxText, editorOf, placeCursor, setText, typeInto } from "./test-composer.js";

const saveDroppedFile = vi.hoisted(() => vi.fn());
const deleteFile = vi.hoisted(() => vi.fn());
vi.mock("../files/queries.js", () => ({
	saveDroppedFile,
	useFileMutations: () => ({ remove: { mutate: deleteFile } }),
}));

const TERMINAL = "11111111-1111-4111-8111-111111111111";

let sent: unknown[];
let accept: boolean;
let store: ChatStore;
let seq: number;

type Handler = ((event: unknown) => void) | null;
let recognizer: { onresult: Handler; onerror: Handler; onend: Handler } | null = null;
class FakeRecognition {
	continuous = false;
	interimResults = false;
	lang = "";
	onresult: Handler = null;
	onerror: Handler = null;
	onend: Handler = null;
	start() {
		recognizer = this;
	}
	stop() {}
	abort() {}
}

function emit(type: string, body: Record<string, unknown> = {}) {
	act(() => {
		store
			.getState()
			.receive(JSON.stringify({ type, sessionId: TERMINAL, seq: seq++, ...body }));
	});
}

function settings(body: Record<string, unknown> = {}) {
	emit("settings", {
		agent: "claude",
		model: "claude-sonnet-4-5",
		effort: "medium",
		mode: "default",
		...body,
	});
}

beforeEach(() => {
	sent = [];
	accept = true;
	seq = 0;
	recognizer = null;
	resetSpeechSupport();
	store = createChatStore((message) => {
		sent.push(message);
		return accept;
	});
	emit("snapshot", { cards: [], turnRunning: false, truncated: false });
	saveDroppedFile.mockImplementation(
		async (_w: string, _p: string, paths: string[]) => paths[0],
	);
	vi.stubGlobal("SpeechRecognition", FakeRecognition);
	vi.stubGlobal(
		"URL",
		Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }),
	);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ ...EDITOR_SETTINGS_DEFAULTS, timezones: [] })),
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	saveDroppedFile.mockReset();
	deleteFile.mockReset();
	forgetComposerDrafts();
});

function draw(
	onSide?: (question: string) => string | null,
	handle?: { current: ComposerHandle | null },
) {
	return render(
		<QueryClientProvider
			client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
		>
			<ToastProvider>
				<Composer
					store={store}
					readAloud={{ on: false, set: () => {} }}
					workspaceId="w"
					projectId="p"
					terminalId={TERMINAL}
					onSide={onSide}
					handle={handle}
				/>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

function input(): HTMLElement {
	return screen.getByTestId("chat-composer-input");
}

function type(text: string) {
	setText(input(), text);
}

function value(): string {
	return boxText(input());
}

function file(name: string, type: string, size = 10): File {
	const made = new File(["x"], name, { type });
	Object.defineProperty(made, "size", { value: size });
	return made;
}

function paste(files: File[]) {
	fireEvent.paste(input(), {
		clipboardData: { files, items: [], types: ["Files"], getData: () => "" },
	});
}

/** The host's echo of the student's message, which ends the send. */
function echo(text: string, id = `u-${seq}`, attachments?: { path: string }[]) {
	emit("message", {
		id,
		role: "user",
		markdown: text,
		...(attachments ? { attachments } : {}),
	});
}

function status(): string {
	return screen.getByTestId("chat-composer-status").textContent ?? "";
}

function alert(): string {
	return screen.getByTestId("chat-composer-error").textContent ?? "";
}

test("Enter sends the text and clears the box; Shift+Enter adds a line", () => {
	draw();
	type("Add");
	placeCursor(input(), 3);
	fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
	typeInto(input(), "a test");
	expect(sent).toEqual([]);
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([{ type: "send", text: "Add\na test", attachments: [] }]);
	echo("Add\na test");
	expect(value()).toBe("");
});

test("text typed after sending is kept when the echo arrives", () => {
	draw();
	type("first");
	fireEvent.keyDown(input(), { key: "Enter" });
	type("second");
	echo("first");
	expect(value()).toBe("second");
});

test("an empty message is not sent, and Enter during composition is left alone", () => {
	draw();
	fireEvent.keyDown(input(), { key: "Enter" });
	type("   ");
	fireEvent.keyDown(input(), { key: "Enter" });
	type("日本");
	fireEvent.compositionStart(input());
	fireEvent.keyDown(input(), { key: "Enter", isComposing: true, keyCode: 229 });
	expect(sent).toEqual([]);
});

test("the Send button sends", () => {
	draw();
	type("hi");
	fireEvent.click(screen.getByTestId("chat-composer-send"));
	expect(sent).toEqual([{ type: "send", text: "hi", attachments: [] }]);
});

test("text that could not be sent stays in the box with the not-sent message", () => {
	accept = false;
	draw();
	type("hello");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(alert()).toMatch(/was not sent/);
	expect(value()).toBe("hello");
	accept = true;
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(alert()).toBe("");
	echo("hello");
	expect(value()).toBe("");
});

test("Send and Stop are icon buttons named for what they do", () => {
	draw();
	const send = screen.getByRole("button", { name: "Send" });
	expect(send).toBe(screen.getByTestId("chat-composer-send"));
	expect(send.getAttribute("type")).toBe("submit");
	expect(send.textContent).toBe("");
	expect(send.querySelector("svg")).toBeTruthy();
});

test("while a turn runs, Stop sits beside a Send that still sends, and Stop interrupts", () => {
	draw();
	expect(screen.queryByTestId("chat-composer-stop")).toBeNull();
	emit("turn.started", { at: 0 });
	const send = screen.getByTestId("chat-composer-send");
	type("also check the tests");
	expect(send.hasAttribute("aria-disabled")).toBe(false);
	expect(send.hasAttribute("aria-describedby")).toBe(false);
	fireEvent.click(send);
	expect(sent).toEqual([
		{ type: "send", text: "also check the tests", attachments: [] },
	]);
	fireEvent.click(screen.getByRole("button", { name: "Stop" }));
	expect(sent.at(-1)).toEqual({ type: "interrupt" });
	emit("turn.finished", { at: 1, status: "interrupted" });
	expect(screen.queryByTestId("chat-composer-stop")).toBeNull();
});

test("while a turn runs the foot says Enter sends without stopping, and Esc stops", () => {
	draw();
	const hint = () => screen.getByTestId("chat-composer-hint").textContent;
	expect(hint()).toBe(
		"Enter sends, Shift+Enter adds a line, Up and Down step through your sent messages.",
	);
	emit("turn.started", { at: 0 });
	expect(hint()).toBe("Enter sends without stopping Claude. Esc stops it.");
});

test("when Stop ends the turn while it holds the keyboard, the message box takes it", () => {
	draw();
	emit("turn.started", { at: 0 });
	const stop = screen.getByRole("button", { name: "Stop" });
	stop.focus();
	fireEvent.click(stop);
	emit("turn.finished", { at: 1, status: "interrupted" });
	expect(document.activeElement).toBe(input());
});

test("a turn that ends while the keyboard is elsewhere leaves the keyboard alone", () => {
	draw();
	emit("turn.started", { at: 0 });
	const send = screen.getByTestId("chat-composer-send");
	send.focus();
	emit("turn.finished", { at: 1, status: "done" });
	expect(document.activeElement).toBe(send);
});

test("while a sent message waits for the host, Send says why it waits", () => {
	draw();
	type("hi");
	fireEvent.keyDown(input(), { key: "Enter" });
	const send = screen.getByTestId("chat-composer-send");
	expect(send.getAttribute("aria-disabled")).toBe("true");
	expect(
		document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent,
	).toBe("Wait for your last message to reach Claude.");
	echo("hi");
	// The box is empty again, so Send now waits for something to send.
	expect(
		document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent,
	).toBe("Type a message or attach a file first.");
});

test("an empty box leaves Send focusable but unavailable, and says why", () => {
	draw();
	const send = screen.getByTestId("chat-composer-send");
	expect(send.getAttribute("aria-disabled")).toBe("true");
	expect(
		document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent,
	).toBe("Type a message or attach a file first.");
	type("   ");
	expect(send.getAttribute("aria-disabled")).toBe("true");
	type("hi");
	expect(send.hasAttribute("aria-disabled")).toBe(false);
	expect(send.hasAttribute("aria-describedby")).toBe(false);
	fireEvent.click(send);
	expect(sent).toEqual([{ type: "send", text: "hi", attachments: [] }]);
});

test("entering a code block is announced once, with how to send and how to leave", () => {
	draw();
	typeInto(input(), "```");
	fireEvent.keyDown(input(), { key: "Enter" });
	const announced = status();
	expect(announced).toMatch(
		/^In a code block\. In code, Enter adds a line\. (Ctrl|Cmd)\+Enter sends\. Press Enter three times at the end to leave it\.$/,
	);
	// Leaving empties the region, so the next code block is read out again.
	act(() => {
		(input() as TiptapEditorHTMLElement).editor?.commands.clearContent(true);
	});
	expect(status()).toBe("");
	typeInto(input(), "```");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(status()).toBe(announced);
});

test("Escape in the box stops a running turn, and does nothing when none runs", () => {
	draw();
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([]);
	emit("turn.started", { at: 0 });
	fireEvent.keyDown(input(), { key: "Escape", shiftKey: true });
	expect(sent).toEqual([]);
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([{ type: "interrupt" }]);
});

test("Escape leaves an open picker menu to close itself and does not stop the turn", async () => {
	draw();
	settings();
	emit("turn.started", { at: 0 });
	fireEvent.click(screen.getByTestId("composer-options"));
	const trigger = screen.getByTestId("composer-model");
	trigger.focus();
	fireEvent.keyDown(trigger, { key: "ArrowDown" });
	await screen.findByRole("menu", { name: /^Model / });
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([]);
});

/** The student types /mcp and Enter, which opens Chat options with the MCP list showing. */
async function openMcp() {
	act(() =>
		store.setState({
			commands: [
				{ name: "mcp", description: "Show your MCP servers", terminalOnly: false },
			],
			mcp: [{ name: "github", status: "connected" }],
		}),
	);
	act(() => input().focus());
	typeInto(input(), "/mc");
	await screen.findByRole("listbox");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(screen.getByTestId("composer-mcp").getAttribute("aria-expanded")).toBe("true");
}

test("after /mcp and closing the options, Escape stops a running turn", async () => {
	draw();
	settings();
	await openMcp();
	fireEvent.click(screen.getByTestId("composer-options"));
	emit("turn.started", { at: 0 });
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([{ type: "interrupt" }]);
});

test("after /mcp and closing the options, Up and Down step through history again", async () => {
	draw();
	settings();
	sendEach("one", "two");
	await openMcp();
	fireEvent.click(screen.getByTestId("composer-options"));
	up();
	expect(value()).toBe("two");
	up();
	expect(value()).toBe("one");
	down();
	expect(value()).toBe("two");
});

test("the MCP disclosure reads as collapsed once its panel is hidden", async () => {
	draw();
	settings();
	await openMcp();
	fireEvent.click(screen.getByTestId("composer-options"));
	expect(screen.getByTestId("composer-options").getAttribute("aria-expanded")).toBe(
		"false",
	);
	const field = screen.getByTestId("composer-mcp");
	expect(field.getAttribute("aria-expanded")).toBe("false");
	expect(screen.getByTestId("composer-mcp-list").hidden).toBe(true);
});

test("Escape in the box closes Chat options opened by /mcp, then stops the turn", async () => {
	draw();
	settings();
	emit("turn.started", { at: 0 });
	await openMcp();
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(screen.getByTestId("composer-options").getAttribute("aria-expanded")).toBe(
		"false",
	);
	expect(sent).toEqual([]);
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([{ type: "interrupt" }]);
});

test("while a turn runs and Chat options is open, the hint says Esc closes it first", async () => {
	draw();
	settings();
	emit("turn.started", { at: 0 });
	const hint = () => screen.getByTestId("chat-composer-hint").textContent;
	await openMcp();
	expect(hint()).toBe(
		"Enter sends without stopping Claude. Esc closes Chat options, then stops it.",
	);
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(hint()).toBe("Enter sends without stopping Claude. Esc stops it.");
});

test("Up and Down keep the history while Chat options are open", async () => {
	draw();
	settings();
	sendEach("one");
	await openMcp();
	up();
	expect(value()).toBe("one");
});

test("a picker that goes away with its menu open leaves Escape and history to the box", async () => {
	const model = (value: string, displayName: string, resolvedModel = value) => ({
		value,
		displayName,
		resolvedModel,
		description: "A model",
		supportsAutoMode: true,
	});
	const latest = model("opus", "Opus 5.5", "claude-opus-5-5");
	act(() => store.setState({ models: [latest, model("claude-opus-4-8", "Opus 4.8")] }));
	draw();
	settings({ model: "opus" });
	sendEach("one");
	fireEvent.click(screen.getByTestId("composer-options"));
	const trigger = screen.getByTestId("composer-version");
	trigger.focus();
	fireEvent.keyDown(trigger, { key: "ArrowDown" });
	await screen.findByRole("menu", { name: /^Version / });
	// The new list has no pinned versions, so the Version picker and its menu go.
	act(() => store.setState({ models: [latest] }));
	expect(screen.queryByTestId("composer-version")).toBeNull();
	up();
	expect(value()).toBe("one");
	emit("turn.started", { at: 0 });
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(screen.getByTestId("composer-options").getAttribute("aria-expanded")).toBe(
		"false",
	);
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent.at(-1)).toEqual({ type: "interrupt" });
});

test("Up in an empty box brings back the last message sent, formatting and all", () => {
	draw();
	fireEvent.keyDown(input(), { key: "ArrowUp" });
	expect(value()).toBe("");
	typeInto(input(), "make it **bold**");
	fireEvent.keyDown(input(), { key: "Enter" });
	echo("make it **bold**");
	expect(value()).toBe("");
	fireEvent.keyDown(input(), { key: "ArrowUp" });
	expect(value()).toBe("make it **bold**");
	expect(input().querySelector("strong")?.textContent).toBe("bold");
});

test("Up on a single-line draft recalls the last message, and Down gives the draft back", () => {
	draw();
	type("first");
	fireEvent.keyDown(input(), { key: "Enter" });
	echo("first");
	type("draft");
	fireEvent.keyDown(input(), { key: "ArrowUp" });
	expect(value()).toBe("first");
	fireEvent.keyDown(input(), { key: "ArrowDown" });
	expect(value()).toBe("draft");
});

/** The student sends each text in turn, and the host echoes it. */
function sendEach(...texts: string[]) {
	for (const text of texts) {
		type(text);
		fireEvent.keyDown(input(), { key: "Enter" });
		echo(text);
	}
}

const up = () => fireEvent.keyDown(input(), { key: "ArrowUp" });
const down = () => fireEvent.keyDown(input(), { key: "ArrowDown" });

test("Up and Down walk this chat's messages from the newest to the oldest and back", () => {
	draw();
	sendEach("one", "two", "three");
	up();
	expect(value()).toBe("three");
	up();
	expect(value()).toBe("two");
	up();
	expect(value()).toBe("one");
	up();
	expect(value()).toBe("one");
	down();
	expect(value()).toBe("two");
	down();
	expect(value()).toBe("three");
	down();
	expect(value()).toBe("");
	down();
	expect(value()).toBe("");
});

test("history comes from the conversation, so a reloaded chat has it, and replies are not in it", () => {
	draw();
	emit("message", { id: "u1", role: "user", markdown: "from before" });
	emit("message", { id: "a1", role: "assistant", markdown: "a reply" });
	emit("message", { id: "u2", role: "user", markdown: "**bold** before" });
	up();
	expect(value()).toBe("**bold** before");
	up();
	expect(value()).toBe("from before");
});

test("Down past the newest gives back exactly what was being typed, formatting and all", () => {
	draw();
	sendEach("one", "two");
	typeInto(input(), "keep **this**");
	up();
	up();
	expect(value()).toBe("one");
	down();
	down();
	expect(value()).toBe("keep **this**");
	expect(input().querySelector("strong")?.textContent).toBe("this");
});

test("after a recall the cursor is at the end of the message", () => {
	draw();
	sendEach("one two");
	up();
	typeInto(input(), "!");
	expect(value()).toBe("one two!");
});

test("Up works only on the first line and Down only on the last", () => {
	draw();
	sendEach("older");
	type("top\nmiddle\nbottom");
	const editor = editorOf(input());
	// Up with the cursor on a lower line moves the cursor, so the text stays.
	act(() => {
		editor.commands.focus("end");
	});
	up();
	expect(value()).toBe("top\nmiddle\nbottom");
	// Down from the first line is left to the box too.
	placeCursor(input(), 1);
	down();
	expect(value()).toBe("top\nmiddle\nbottom");
	// On the first line Up recalls; the draft comes back on the last line's Down.
	up();
	expect(value()).toBe("older");
	down();
	expect(value()).toBe("top\nmiddle\nbottom");
});

test("Down on the last line of a recalled multi-line message goes to the next one", () => {
	draw();
	sendEach("one\ntwo", "last");
	up();
	up();
	expect(value()).toBe("one\ntwo");
	// The cursor is at the end, the last line.
	down();
	expect(value()).toBe("last");
});

test("a selected range is left to the box", () => {
	draw();
	sendEach("older");
	type("draft");
	act(() => {
		editorOf(input()).commands.selectAll();
	});
	up();
	expect(value()).toBe("draft");
});

test("Up with modifier keys is the box's own, and so is a key during composition", () => {
	draw();
	sendEach("older");
	for (const modifier of ["shiftKey", "ctrlKey", "altKey", "metaKey"]) {
		fireEvent.keyDown(input(), { key: "ArrowUp", [modifier]: true });
	}
	fireEvent.keyDown(input(), { key: "ArrowUp", isComposing: true, keyCode: 229 });
	expect(value()).toBe("");
});

test("editing a recalled message ends browsing: it is the draft and Up starts at the newest", () => {
	draw();
	sendEach("one", "two", "three");
	up();
	up();
	expect(value()).toBe("two");
	typeInto(input(), "!");
	// Down has nowhere to go from an edit.
	down();
	expect(value()).toBe("two!");
	up();
	expect(value()).toBe("three");
	down();
	expect(value()).toBe("two!");
});

test("a recalled message is sent as written, and joins the history again", () => {
	draw();
	sendEach("run the tests");
	up();
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent.at(-1)).toEqual({ type: "send", text: "run the tests", attachments: [] });
	echo("run the tests");
	expect(value()).toBe("");
	up();
	expect(value()).toBe("run the tests");
	up();
	expect(value()).toBe("run the tests");
});

test("a message sent and not yet echoed is in the history", () => {
	draw();
	sendEach("one");
	type("two");
	fireEvent.keyDown(input(), { key: "Enter" });
	// The host has not echoed "two" yet; the box still holds it.
	type("");
	up();
	expect(value()).toBe("two");
});

test("a shell command sent is recalled with its bang", () => {
	draw();
	type("!ls");
	fireEvent.keyDown(input(), { key: "Enter" });
	emit("shell", {
		id: "s1",
		command: "ls",
		output: "",
		exitCode: 0,
		truncated: false,
		state: "done",
	});
	up();
	expect(value()).toBe("!ls");
});

test("Up works the same in a Codex chat", () => {
	draw();
	settings({ agent: "codex", model: "gpt-5" });
	sendEach("one", "two");
	up();
	expect(value()).toBe("two");
	up();
	expect(value()).toBe("one");
	down();
	down();
	expect(value()).toBe("");
});

test("a paste of more than 40 lines is attached as a text file with its line count", async () => {
	draw();
	const log = Array.from({ length: 120 }, (_, at) => `error at line ${at}`).join("\n");
	fireEvent.paste(input(), {
		clipboardData: {
			files: [],
			items: [],
			types: ["text/plain"],
			getData: (kind: string) => (kind === "text/plain" ? log : ""),
		},
	});
	const chip = await screen.findByTestId("composer-chip");
	expect(value()).toBe("");
	expect(chip.textContent).toContain("pasted-text.txt");
	// Said where it went, so nobody pastes it again thinking it was lost.
	await waitFor(() =>
		expect(status()).toBe("Pasted 120 lines, attached as pasted-text.txt."),
	);
	expect(screen.getByTestId("composer-chip-size").textContent).toBe("120 lines");
	const saved = saveDroppedFile.mock.calls[0]?.[3] as File;
	expect(saved.name).toBe("pasted-text.txt");
	expect(saved.type).toBe("text/plain");
	expect(await saved.text()).toBe(log);
	expect(saveDroppedFile.mock.calls[0]?.[2]).toEqual(
		expect.arrayContaining([
			expect.stringMatching(/^\.portikus\/pastes\/.+\/pasted-text\.txt$/),
		]),
	);
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{
			type: "send",
			text: "",
			attachments: [{ path: await saveDroppedFile.mock.results[0]?.value }],
		},
	]);
});

test("a long paste sent and pasted again at once is a new file, and the sent one is not deleted", async () => {
	draw();
	const log = Array.from({ length: 60 }, (_, at) => `l${at}`).join("\n");
	const pasteLog = () =>
		fireEvent.paste(input(), {
			clipboardData: {
				files: [],
				items: [],
				types: ["text/plain"],
				getData: (kind: string) => (kind === "text/plain" ? log : ""),
			},
		});
	pasteLog();
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toHaveLength(1);
	pasteLog();
	await waitFor(() => expect(saveDroppedFile).toHaveBeenCalledTimes(2));
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(2));
	expect(deleteFile).not.toHaveBeenCalled();
	expect(value()).toBe("");
});

test("the same long text pasted twice at once goes in the box once, and the first paste's chip and file go", async () => {
	draw();
	const log = Array.from({ length: 60 }, (_, at) => `l${at}`).join("\n");
	const pasteLog = () =>
		fireEvent.paste(input(), {
			clipboardData: {
				files: [],
				items: [],
				types: ["text/plain"],
				getData: (kind: string) => (kind === "text/plain" ? log : ""),
			},
		});
	pasteLog();
	pasteLog();
	await waitFor(() => expect(status()).toBe("Pasted 60 lines inline."));
	expect(screen.queryByTestId("composer-chip")).toBeNull();
	expect(value()).toBe(log);
	expect(saveDroppedFile).toHaveBeenCalledTimes(1);
	expect(deleteFile).toHaveBeenCalledWith(await saveDroppedFile.mock.results[0]?.value);
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([{ type: "send", text: log, attachments: [] }]);
});

function pasteLines(count: number, prefix = "l") {
	const log = Array.from({ length: count }, (_, at) => `${prefix}${at}`).join("\n");
	fireEvent.paste(input(), {
		clipboardData: {
			files: [],
			items: [],
			types: ["text/plain"],
			getData: (kind: string) => (kind === "text/plain" ? log : ""),
		},
	});
	return log;
}

function insertButton(name = "pasted-text.txt") {
	return screen.getByRole("button", {
		name: `Insert pasted text inline (${name})`,
	});
}

test("Insert as text puts the long paste in the box at the cursor, deletes its file, says so and focuses the box", async () => {
	draw();
	type("before after");
	placeCursor(input(), 7);
	const log = pasteLines(60);
	await screen.findByTestId("composer-chip");
	expect(value()).toBe("before after");
	fireEvent.click(insertButton());
	expect(screen.queryByTestId("composer-chip")).toBeNull();
	expect(value()).toBe(`before ${log}after`);
	expect(deleteFile).toHaveBeenCalledTimes(1);
	expect(deleteFile).toHaveBeenCalledWith(await saveDroppedFile.mock.results[0]?.value);
	await waitFor(() => expect(status()).toBe("Inserted 60 lines as text."));
	// The cursor is at the end of the inserted text: typing continues from there.
	expect(editorOf(input()).view.hasFocus()).toBe(true);
	typeInto(input(), "!");
	expect(value()).toBe(`before ${log}!after`);
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{ type: "send", text: `before ${log}!after`, attachments: [] },
	]);
});

test("Insert as text fills an empty box, and only that chip's paste moves", async () => {
	draw();
	pasteLines(50, "a");
	await screen.findByTestId("composer-chip");
	pasteLines(60, "b");
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(2));
	fireEvent.click(insertButton("pasted-text-2.txt"));
	expect(value()).toBe(Array.from({ length: 60 }, (_, at) => `b${at}`).join("\n"));
	const left = screen.getAllByTestId("composer-chip");
	expect(left).toHaveLength(1);
	expect(left[0]?.textContent).toContain("pasted-text.txt");
	expect(deleteFile).toHaveBeenCalledTimes(1);
});

test("a picture's chip has no Insert as text button", async () => {
	draw();
	paste([file("image.png", "image/png")]);
	await screen.findByTestId("composer-chip");
	expect(screen.queryByTestId("composer-chip-insert")).toBeNull();
});

test("once a message names the paste's file there is no Insert as text, and the file is kept", async () => {
	draw();
	pasteLines(60);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toHaveLength(1);
	// Sent, not yet echoed: the chip stays but cannot be turned into text.
	expect(screen.getByTestId("composer-chip")).toBeTruthy();
	expect(screen.queryByTestId("composer-chip-insert")).toBeNull();
	echo("");
	await waitFor(() => expect(screen.queryByTestId("composer-chip")).toBeNull());
	expect(deleteFile).not.toHaveBeenCalled();
	expect(value()).toBe("");
});

test("after a send the host refused, the paste can be inserted again", async () => {
	draw();
	pasteLines(60);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(screen.queryByTestId("composer-chip-insert")).toBeNull();
	emit("error", { message: "no" });
	await waitFor(() => expect(screen.getByTestId("composer-chip-insert")).toBeTruthy());
});

test("Remove moves the keyboard to the next chip's Remove button, not its Insert button", async () => {
	draw();
	pasteLines(50, "a");
	await screen.findByTestId("composer-chip");
	pasteLines(60, "b");
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(2));
	fireEvent.click(screen.getByRole("button", { name: "Remove pasted-text.txt" }));
	await waitFor(() =>
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Remove pasted-text-2.txt" }),
		),
	);
});

test("each long paste gets its own file, chip and Remove name", async () => {
	draw();
	const pasteLines = (count: number) =>
		fireEvent.paste(input(), {
			clipboardData: {
				files: [],
				items: [],
				types: ["text/plain"],
				getData: (kind: string) =>
					kind === "text/plain"
						? Array.from({ length: count }, (_, at) => `l${at}`).join("\n")
						: "",
			},
		});
	pasteLines(50);
	await screen.findByTestId("composer-chip");
	pasteLines(60);
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(2));
	await waitFor(() =>
		expect(status()).toBe("Pasted 60 lines, attached as pasted-text-2.txt."),
	);
	expect(saveDroppedFile.mock.calls.map((call) => (call[3] as File).name)).toEqual([
		"pasted-text.txt",
		"pasted-text-2.txt",
	]);
	expect(
		screen.getAllByRole("button", { name: /^Remove / }).map((b) => b.ariaLabel),
	).toEqual(["Remove pasted-text.txt", "Remove pasted-text-2.txt"]);
});

test("the microphone sits after the settings, next to Send", async () => {
	draw();
	const mic = await screen.findByTestId(`chat-voice-${TERMINAL}`);
	const send = screen.getByTestId("chat-composer-send");
	expect(mic.parentElement).toBe(send.parentElement);
	const model = screen.getByText("Model");
	expect(
		model.compareDocumentPosition(mic) & Node.DOCUMENT_POSITION_FOLLOWING,
	).toBeTruthy();
});

test("Enter sends a message while a turn runs", () => {
	draw();
	emit("turn.started", { at: 0 });
	type("next");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([{ type: "send", text: "next", attachments: [] }]);
});

test("a pasted picture is saved, shown as a removable chip, and sent as a path", async () => {
	draw();
	paste([file("image.png", "image/png")]);
	const chip = await screen.findByTestId("composer-chip");
	expect(chip.querySelector("img")).toBeTruthy();
	expect(saveDroppedFile).toHaveBeenCalledWith(
		"w",
		"p",
		expect.arrayContaining([
			expect.stringMatching(/^\.portikus\/pastes\/.+\/image\.png$/),
		]),
		expect.any(File),
	);
	expect(status()).toBe("Attached 1 file.");
	const path = saveDroppedFile.mock.results[0]?.value;
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{ type: "send", text: "", attachments: [{ path: await path }] },
	]);
	// The chip stays until the host has the message.
	expect(screen.getByTestId("composer-chip")).toBeTruthy();
	echo("");
	expect(screen.queryByTestId("composer-chip")).toBeNull();
});

test("a nameless pasted picture gets a name", async () => {
	draw();
	paste([file("", "image/png")]);
	await screen.findByTestId("composer-chip");
	const saved = saveDroppedFile.mock.calls[0]?.[3] as File;
	expect(saved.name).toBe("pasted.png");
});

test("pasting plain text is left to the browser", () => {
	draw();
	paste([]);
	expect(saveDroppedFile).not.toHaveBeenCalled();
});

test("a drag entering the composer is cancelled only when it carries files", () => {
	draw();
	const form = screen.getByTestId("chat-composer");
	const other = createEvent.dragEnter(form, {
		dataTransfer: { types: ["text/plain"] },
	});
	fireEvent(form, other);
	expect(other.defaultPrevented).toBe(false);
	const files = createEvent.dragEnter(form, { dataTransfer: { types: ["Files"] } });
	fireEvent(form, files);
	expect(files.defaultPrevented).toBe(true);
	expect(form.className).toContain("is-dragging");
});

test("a dropped file is saved, and a drag without files does nothing", async () => {
	draw();
	const form = screen.getByTestId("chat-composer");
	fireEvent.dragOver(form, { dataTransfer: { types: ["text/plain"] } });
	expect(form.className).not.toContain("is-dragging");
	fireEvent.dragOver(form, { dataTransfer: { types: ["Files"] } });
	expect(form.className).toContain("is-dragging");
	fireEvent.dragLeave(form, { relatedTarget: document.body });
	expect(form.className).not.toContain("is-dragging");
	fireEvent.drop(form, {
		dataTransfer: { types: ["Files"], files: [file("notes.pdf", "application/pdf")] },
	});
	const chip = await screen.findByTestId("composer-chip");
	// Other files are sent as paths, with no thumbnail.
	expect(chip.querySelector("img")).toBeNull();
	expect(chip.textContent).toContain("notes.pdf");
});

test("a mounted chat is listed as a drop target and its files become chips", async () => {
	const targets = renderHook(() => useAgentDropTargets());
	expect(targets.result.current).toEqual([]);
	draw();
	expect(targets.result.current).toHaveLength(1);
	const [target] = targets.result.current;
	expect(target).toMatchObject({
		terminalId: TERMINAL,
		label: "Claude Code (GUI)",
	});
	let arrived: boolean | undefined;
	await act(async () => {
		arrived = await target?.deliver([
			file("a.png", "image/png"),
			file("notes.pdf", "application/pdf"),
		]);
	});
	expect(arrived).toBe(true);
	expect(saveDroppedFile).toHaveBeenCalledTimes(2);
	const chips = await screen.findAllByTestId("composer-chip");
	expect(chips.map((chip) => chip.textContent)).toEqual([
		expect.stringContaining("a.png"),
		expect.stringContaining("notes.pdf"),
	]);
	// Nothing was sent: the files only wait as attachments.
	expect(sent).toEqual([]);
});

test("a delivery to a chat that saves nothing resolves to false", async () => {
	saveDroppedFile.mockRejectedValue(new Error("disk full"));
	const targets = renderHook(() => useAgentDropTargets());
	draw();
	const [target] = targets.result.current;
	let arrived: boolean | undefined;
	await act(async () => {
		arrived = await target?.deliver([file("a.png", "image/png")]);
	});
	expect(arrived).toBe(false);
});

test("a chat that unmounts is no longer a drop target", () => {
	const targets = renderHook(() => useAgentDropTargets());
	draw();
	expect(targets.result.current).toHaveLength(1);
	cleanup();
	expect(renderHook(() => useAgentDropTargets()).result.current).toEqual([]);
});

test("the listed name follows the chat's agent", () => {
	const targets = renderHook(() => useAgentDropTargets());
	draw();
	settings({ agent: "codex" });
	expect(targets.result.current.map((target) => target.label)).toEqual(["Codex (GUI)"]);
});

test("a drop that is not files is ignored", () => {
	draw();
	fireEvent.drop(screen.getByTestId("chat-composer"), {
		dataTransfer: { types: ["text/plain"], files: [] },
	});
	expect(saveDroppedFile).not.toHaveBeenCalled();
});

test("the attach button opens the picker and chosen files become chips", async () => {
	draw();
	const picker = screen.getByTestId("chat-composer-file") as HTMLInputElement;
	const click = vi.spyOn(picker, "click");
	fireEvent.click(screen.getByTestId("chat-composer-attach"));
	expect(click).toHaveBeenCalled();
	fireEvent.change(picker, { target: { files: [file("a.png", "image/png")] } });
	expect(await screen.findByTestId("composer-chip")).toBeTruthy();
});

test("/btw with files attached is refused, since side questions are text only, and nothing is sent", async () => {
	emit("commands", {
		commands: [{ name: "btw", description: "", argumentHint: "", terminalOnly: false }],
	});
	const onSide = vi.fn(() => null);
	draw(onSide);
	paste([file("a.png", "image/png")]);
	await screen.findByTestId("composer-chip");
	type("/btw why?");
	fireEvent.keyDown(input(), { key: "Escape" });
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(alert()).toBe(SIDE_TEXT_ONLY);
	expect(onSide).not.toHaveBeenCalled();
	expect(sent).toEqual([]);
	expect(value()).toContain("/btw why?");
});

test("removing a chip leaves it out of the message", async () => {
	draw();
	paste([file("a.png", "image/png")]);
	await screen.findByTestId("composer-chip");
	fireEvent.click(screen.getByRole("button", { name: "Remove a.png" }));
	expect(screen.queryByTestId("composer-chip")).toBeNull();
	type("hi");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([{ type: "send", text: "hi", attachments: [] }]);
});

test("a picture that cannot be made small enough is refused with a reason", async () => {
	draw();
	paste([file("big.gif", "image/gif", MAX_CHAT_IMAGE_BYTES + 1)]);
	await waitFor(() => expect(alert()).toMatch(/big\.gif is over 5 MB/));
	expect(saveDroppedFile).not.toHaveBeenCalled();
});

test("an SVG is refused, by type or by name", () => {
	draw();
	paste([file("logo.svg", "image/svg+xml")]);
	expect(alert()).toMatch(/SVG/);
	paste([file("logo.SVG", "")]);
	expect(alert()).toMatch(/SVG/);
	expect(saveDroppedFile).not.toHaveBeenCalled();
});

test("a file with an unusable name is refused", () => {
	draw();
	paste([file("a/b.png", "image/png")]);
	expect(alert()).not.toBe("");
	expect(saveDroppedFile).not.toHaveBeenCalled();
});

test("a file over the upload cap is refused", async () => {
	draw();
	paste([file("huge.zip", "application/zip", 1024 * 1024 * 1024)]);
	await waitFor(() => expect(alert()).toMatch(/too large/));
});

test("removing a chip moves the keyboard to the next one, then the one before, then the box", async () => {
	draw();
	paste([
		file("a.png", "image/png"),
		file("b.png", "image/png"),
		file("c.png", "image/png"),
	]);
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(3));
	fireEvent.click(screen.getByRole("button", { name: "Remove a.png" }));
	expect(document.activeElement).toBe(
		screen.getByRole("button", { name: "Remove b.png" }),
	);
	expect(status()).toBe("Removed a.png.");
	fireEvent.click(screen.getByRole("button", { name: "Remove c.png" }));
	expect(document.activeElement).toBe(
		screen.getByRole("button", { name: "Remove b.png" }),
	);
	fireEvent.click(screen.getByRole("button", { name: "Remove b.png" }));
	expect(document.activeElement).toBe(input());
});

test("an eleventh attachment is refused", async () => {
	draw();
	paste(
		Array.from({ length: MAX_CHAT_ATTACHMENTS }, (_, i) =>
			file(`f${i}.png`, "image/png"),
		),
	);
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(10));
	paste([file("one-more.png", "image/png")]);
	expect(alert()).toMatch(/10 files/);
	expect(screen.getAllByTestId("composer-chip")).toHaveLength(10);
	expect(saveDroppedFile).toHaveBeenCalledTimes(10);
	// Removing one makes room again.
	fireEvent.click(screen.getByRole("button", { name: "Remove f0.png" }));
	paste([file("one-more.png", "image/png")]);
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(10));
});

test("a failed save is a toast, frees the slot, and keeps earlier chips", async () => {
	saveDroppedFile
		.mockImplementationOnce(async (_w: string, _p: string, paths: string[]) => paths[0])
		.mockRejectedValueOnce(new Error("disk full"));
	draw();
	paste([
		file("a.png", "image/png"),
		file("b.png", "image/png"),
		file("c.png", "image/png"),
	]);
	await screen.findByTestId("composer-chip");
	await waitFor(() => expect(screen.queryByTestId("composer-saving")).toBeNull());
	expect(screen.getAllByTestId("composer-chip")).toHaveLength(1);
	expect(saveDroppedFile).toHaveBeenCalledTimes(2);
	expect(await screen.findByText(/Something went wrong|failed|wrong/i)).toBeTruthy();
});

test("Send waits while files are still being saved", async () => {
	let finish: (path: string) => void = () => {};
	saveDroppedFile.mockImplementationOnce(
		() => new Promise<string>((resolve) => (finish = resolve)),
	);
	draw();
	type("look");
	paste([file("a.png", "image/png")]);
	expect(await screen.findByTestId("composer-saving")).toBeTruthy();
	// Still focusable, and says why it waits.
	const send = screen.getByTestId("chat-composer-send");
	expect(send.getAttribute("aria-disabled")).toBe("true");
	expect(
		document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent,
	).toBe("Wait for the files to finish saving.");
	expect(status()).toBe("Attaching 1 file…");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([]);
	await act(async () => finish(".portikus/pastes/s/a.png"));
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{ type: "send", text: "look", attachments: [{ path: ".portikus/pastes/s/a.png" }] },
	]);
});

test("a message over the contract's limit is not sent, and says how to fix it", () => {
	draw();
	type("x".repeat(100_001));
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([]);
	expect(alert()).toBe(
		"Your message was not sent because it is 100,001 characters long, over the limit of 100,000. Shorten it and send again.",
	);
	type("x".repeat(100_000));
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toHaveLength(1);
});

test("the box is a labelled combobox, for its menus, described by the key hint", () => {
	draw();
	const box = screen.getByRole("combobox", { name: "Message Claude Code" });
	expect(box).toBe(input());
	expect(box.getAttribute("aria-expanded")).toBe("false");
	expect(box.getAttribute("aria-autocomplete")).toBe("list");
	// A combobox may not carry aria-placeholder; its advice is in the description.
	expect(box.hasAttribute("aria-placeholder")).toBe(false);
	const hint = (box.getAttribute("aria-describedby") ?? "")
		.split(" ")
		.map((id) => document.getElementById(id)?.textContent)
		.filter(Boolean);
	expect(hint).toEqual([
		"Type / for commands or @ for files. Paste or drop images to attach them.",
		"Enter sends, Shift+Enter adds a line, Up and Down step through your sent messages.",
	]);
});

test("Markdown typed in the box is sent as the same Markdown text", () => {
	draw();
	typeInto(input(), "Use **bold**, `code` and\n- a list\nof two");
	expect(input().querySelector("strong")).toBeTruthy();
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{
			type: "send",
			text: "Use **bold**, `code` and\n\n- a list\n- of two",
			attachments: [],
		},
	]);
	echo("Use **bold**, `code` and\n\n- a list\n- of two");
	expect(value()).toBe("");
});

test("a message starting with ! marks the box as a shell command and says so once", () => {
	draw();
	const shell = () => screen.queryByTestId("chat-composer-shell");
	const form = screen.getByTestId("chat-composer");
	type("! ");
	// Nothing to run yet: a lone ! is no command (shellCommand.ts).
	expect(shell()).toBeNull();
	expect(status()).toBe("");
	type("!ls");
	expect(shell()?.textContent).toBe("Shell");
	expect(shell()?.getAttribute("aria-hidden")).toBe("true");
	expect(form.classList.contains("is-shell")).toBe(true);
	expect(status()).toBe("Shell command mode");
	expect(screen.getByTestId("chat-composer-hint").textContent).toMatch(
		/^Shell command\. Enter runs it/,
	);
	// The text stays as typed, and Enter sends it as the host's message.
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([{ type: "send", text: "!ls", attachments: [] }]);
	// Leaving the mode clears the announcement, so entering it again is said again.
	type("ls");
	expect(shell()).toBeNull();
	expect(form.classList.contains("is-shell")).toBe(false);
	expect(status()).toBe("");
	expect(screen.getByTestId("chat-composer-hint").textContent).toMatch(/^Enter sends/);
	type("  !pwd");
	expect(shell()).not.toBeNull();
	expect(status()).toBe("Shell command mode");
});

const SHELL = {
	id: "sh-1",
	command: "pwd",
	output: "",
	exitCode: null,
	truncated: false,
	state: "running",
};

test("a ! command is accepted when the host adds it, and the box empties", async () => {
	draw();
	type("!pwd");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([{ type: "send", text: "!pwd", attachments: [] }]);
	// No message echo comes for a command; the host's shell item is the answer.
	emit("shell", SHELL);
	await waitFor(() => expect(value()).toBe(""));
	expect(screen.queryByTestId("chat-composer-shell")).toBeNull();
});

test("a ! command the host refused leaves the text to try again", async () => {
	draw();
	type("!pwd");
	fireEvent.keyDown(input(), { key: "Enter" });
	emit("error", { message: "Wait for the shell command to finish." });
	await waitFor(() => expect(screen.getByTestId("chat-composer-send")).toBeTruthy());
	expect(value()).toBe("!pwd");
});

test("an older command is not the answer to a ! command sent after it", async () => {
	draw();
	emit("shell", { ...SHELL, id: "old", state: "done", exitCode: 0 });
	type("!pwd");
	fireEvent.keyDown(input(), { key: "Enter" });
	// A replay of the old command, same id, changes nothing.
	emit("shell", { ...SHELL, id: "old", state: "done", exitCode: 0 });
	expect(value()).toBe("!pwd");
	emit("shell", SHELL);
	await waitFor(() => expect(value()).toBe(""));
});

test("while a ! command runs, Stop interrupts it and goes with the command", () => {
	draw();
	expect(screen.queryByTestId("chat-composer-stop")).toBeNull();
	emit("shell", SHELL);
	expect(screen.getByTestId("chat-composer-hint").textContent).toBe(
		"The command is running. Esc stops it.",
	);
	fireEvent.click(screen.getByRole("button", { name: "Stop" }));
	expect(sent.at(-1)).toEqual({ type: "interrupt" });
	emit("shell", { ...SHELL, state: "done", exitCode: 130 });
	expect(screen.queryByTestId("chat-composer-stop")).toBeNull();
});

test("while a ! command runs and Chat options is open, the hint says Esc closes it first", async () => {
	draw();
	settings();
	emit("shell", SHELL);
	const hint = () => screen.getByTestId("chat-composer-hint").textContent;
	await openMcp();
	expect(hint()).toBe(
		"The command is running. Esc closes Chat options, then stops it.",
	);
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([]);
	expect(hint()).toBe("The command is running. Esc stops it.");
});

test("Escape stops a running ! command too", () => {
	draw();
	emit("shell", SHELL);
	fireEvent.keyDown(input(), { key: "Escape" });
	expect(sent).toEqual([{ type: "interrupt" }]);
});

test("a ! that is not the first character is not shell mode", () => {
	draw();
	type("hello !ls");
	expect(screen.queryByTestId("chat-composer-shell")).toBeNull();
	type("```\n!ls");
	expect(screen.queryByTestId("chat-composer-shell")).toBeNull();
});

test("in a code block the hint says Enter adds a line, and Ctrl+Enter sends", () => {
	draw();
	typeInto(input(), "``` ");
	expect(screen.getByTestId("chat-composer-hint").textContent).toMatch(
		/^In code, Enter adds a line\. (Ctrl|Cmd)\+Enter sends\.$/,
	);
	typeInto(input(), "ls");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([]);
	fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true });
	expect(sent).toEqual([{ type: "send", text: "```\nls\n\n```", attachments: [] }]);
});

async function hold() {
	const mic = await screen.findByTestId(`chat-voice-${TERMINAL}`);
	fireEvent.pointerDown(mic, { button: 0, pointerId: 1 });
	return mic;
}

function say(text: string, isFinal: boolean) {
	act(() => {
		const result = Object.assign([{ transcript: text }], { isFinal });
		recognizer?.onresult?.({ resultIndex: 0, results: [result] });
	});
}

test("dictation is inserted at the cursor and is never sent", async () => {
	draw();
	type("fix the bug");
	placeCursor(input(), 3);
	await hold();
	say("now", true);
	expect(value()).toBe("fix now the bug");
	// The cursor ends after the words, inside the first line.
	expect(editorOf(input()).state.selection.from).toBe(1 + "fix now".length);
	say("please", true);
	expect(value()).toBe("fix now please the bug");
	expect(sent).toEqual([]);
});

test("dictation shows interim words in the box without typing them, and starts after nothing with no space", async () => {
	draw();
	await hold();
	say("hel", false);
	const shown = screen.getByTestId("chat-voice-interim");
	expect(shown.textContent).toBe("hel");
	expect(input().contains(shown)).toBe(true);
	expect(value()).toBe("");
	say("hello", true);
	expect(value()).toBe("hello");
	expect(screen.queryByTestId("chat-voice-interim")).toBeNull();
	expect(sent).toEqual([]);
});

test("Alt+Shift+M held in the box listens, and releasing stops", async () => {
	draw();
	await screen.findByTestId(`chat-voice-${TERMINAL}`);
	fireEvent.keyDown(input(), { key: "M", code: "KeyM", altKey: true, shiftKey: true });
	expect(recognizer).not.toBeNull();
	fireEvent.keyDown(input(), {
		key: "M",
		code: "KeyM",
		altKey: true,
		shiftKey: true,
		repeat: true,
	});
	say("spoken", true);
	expect(value()).toBe("spoken");
	fireEvent.keyUp(input(), { key: "M", code: "KeyM" });
	await waitFor(() =>
		expect(
			screen.getByTestId(`chat-voice-${TERMINAL}`).getAttribute("aria-pressed"),
		).toBe("false"),
	);
});

test("without speech recognition there is no microphone", async () => {
	vi.stubGlobal("SpeechRecognition", undefined);
	resetSpeechSupport();
	draw();
	await waitFor(() =>
		expect(screen.queryByTestId(`chat-voice-${TERMINAL}`)).toBeNull(),
	);
});

test("the bypass warning shows only while Bypass is the host's mode", () => {
	draw();
	expect(
		screen.getByText(
			"Enter sends, Shift+Enter adds a line, Up and Down step through your sent messages.",
		),
	).toBeTruthy();
	settings({ mode: "bypassPermissions" });
	expect(screen.getByTestId("chat-bypass-warning").textContent).toMatch(
		/without asking/,
	);
	// The warning takes the hint's line, so the box above does not move.
	expect(
		screen.queryByText(
			"Enter sends, Shift+Enter adds a line, Up and Down step through your sent messages.",
		),
	).toBeNull();
	settings({ mode: "default" });
	expect(screen.queryByTestId("chat-bypass-warning")).toBeNull();
});

const CODEX_MODES = [
	{
		id: "onRequest",
		label: "Auto",
		description: "Works alone.",
		warning: false,
		plan: false,
	},
	{
		id: "fullAccess",
		label: "Full access",
		description: "Full access lets Codex run every command without asking you first.",
		warning: true,
		plan: false,
	},
];

function codex(body: Record<string, unknown> = {}) {
	settings({ agent: "codex", model: "gpt-5.5", mode: "onRequest", ...body });
}

test("a Codex chat names Codex in the box, its tips and its hints", () => {
	draw();
	expect(input().getAttribute("aria-label")).toBe("Message Claude Code");
	codex();
	expect(input().getAttribute("aria-label")).toBe("Message Codex");
	expect(
		input().querySelector("[data-placeholder]")?.getAttribute("data-placeholder"),
	).toBe("Message Codex, or paste or drop images");
	const tips = document.getElementById(
		(input().getAttribute("aria-describedby") ?? "").split(" ")[0] ?? "",
	);
	expect(tips?.textContent).toBe(
		"Type / for commands, $ for skills or @ for files. Paste or drop images to attach them.",
	);
	type("!ls");
	expect(screen.getByTestId("chat-composer-hint").textContent).toBe(
		"Shell command. Enter runs it in the project folder, and Codex sees the output with your next message.",
	);
	type("");
	emit("turn.started", { at: 1 });
	expect(screen.getByTestId("chat-composer-hint").textContent).toBe(
		"Enter sends without stopping Codex. Esc stops it.",
	);
});

test("a mode the host marks as a warning takes the hint's line with its own words, and is announced", () => {
	draw();
	act(() => store.setState({ modes: CODEX_MODES }));
	codex();
	expect(screen.queryByTestId("chat-bypass-warning")).toBeNull();
	codex({ mode: "fullAccess" });
	expect(screen.getByTestId("chat-bypass-warning").textContent).toBe(
		"Full access lets Codex run every command without asking you first.",
	);
	expect(screen.getByTestId("chat-composer-status").textContent).toBe(
		"Full access is on. Full access lets Codex run every command without asking you first.",
	);
});

test("a remount, as a pane split does, keeps the draft's text, formatting and all, and its file", async () => {
	const first = draw();
	typeInto(input(), "make it **bold**");
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	first.unmount();
	draw();
	expect(value()).toBe("make it **bold**");
	expect(input().querySelector("strong")?.textContent).toBe("bold");
	const chips = screen.getAllByTestId("composer-chip");
	expect(chips.map((chip) => chip.textContent)).toEqual([
		expect.stringContaining("notes.pdf"),
	]);
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{
			type: "send",
			text: "make it **bold**",
			attachments: [{ path: await saveDroppedFile.mock.results[0]?.value }],
		},
	]);
});

test("a file still saving when the composer remounts lands once, and Send waits for it", async () => {
	let finish: (path: string) => void = () => {};
	saveDroppedFile.mockImplementation(
		() =>
			new Promise<string>((resolve) => {
				finish = resolve;
			}),
	);
	const first = draw();
	paste([file("notes.pdf", "application/pdf")]);
	await waitFor(() => expect(saveDroppedFile).toHaveBeenCalledTimes(1));
	first.unmount();
	draw();
	const send = screen.getByTestId("chat-composer-send");
	expect(
		document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent,
	).toBe("Wait for the files to finish saving.");
	await act(async () => finish(".portikus/pastes/x/notes.pdf"));
	const chips = await screen.findAllByTestId("composer-chip");
	expect(chips).toHaveLength(1);
	expect(saveDroppedFile).toHaveBeenCalledTimes(1);
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toEqual([
		{ type: "send", text: "", attachments: [{ path: ".portikus/pastes/x/notes.pdf" }] },
	]);
});

test("a sent message is gone from the draft, so a remount after the echo is empty", async () => {
	const first = draw();
	type("hello");
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	echo("hello");
	first.unmount();
	draw();
	expect(value()).toBe("");
	expect(screen.queryByTestId("composer-chip")).toBeNull();
});

test("a starter's text does not replace a draft kept across a remount", () => {
	const first = draw();
	type("my own words");
	first.unmount();
	const handle: { current: ComposerHandle | null } = { current: null };
	draw(undefined, handle);
	act(() => handle.current?.fill("Explain this project"));
	expect(value()).toBe("my own words");
});

function sendReason(): string | null {
	const send = screen.getByTestId("chat-composer-send");
	return (
		document.getElementById(send.getAttribute("aria-describedby") ?? "")?.textContent ??
		null
	);
}

/**
 * The chat's new store and socket after a split: it opens, then the host
 * replays the conversation numbered afresh and sends the settings after it.
 */
function reattach(
	...messages: (
		| string
		| { text: string; id: string; attachments?: { path: string }[] }
	)[]
) {
	store = createChatStore((message) => {
		sent.push(message);
		return accept;
	});
	return () => {
		act(() => store.getState().setConnection("open"));
		emit("snapshot", { cards: [], turnRunning: false, truncated: false });
		for (const message of messages) {
			if (typeof message === "string") echo(message);
			else echo(message.text, message.id, message.attachments);
		}
		settings();
	};
}

test("a message sent just before a split still empties the box and drops its files when the echo comes", async () => {
	const first = draw();
	type("hello");
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	const replay = reattach("earlier");
	draw();
	replay();
	expect(value()).toBe("hello");
	echo("hello");
	expect(value()).toBe("");
	expect(screen.queryByTestId("composer-chip")).toBeNull();
});

test("after a split, a message still on its way cannot be sent again", () => {
	const first = draw();
	type("hello");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	// The replay renumbers an older message past the send; it is not the echo.
	const replay = reattach("earlier");
	draw();
	replay();
	expect(value()).toBe("hello");
	expect(screen.getByTestId("chat-composer-send").getAttribute("aria-disabled")).toBe(
		"true",
	);
	expect(sendReason()).toBe("Wait for your last message to reach Claude.");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toHaveLength(1);
});

test("an echo that came before the split is found in the replay and empties the box", async () => {
	const first = draw();
	type("hello");
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	echo("hello");
	const replay = reattach("earlier", "hello");
	draw();
	replay();
	expect(value()).toBe("");
	expect(screen.queryByTestId("composer-chip")).toBeNull();
	expect(sendReason()).toBe("Type a message or attach a file first.");
});

test("a `!` command sent before a split is found in the replay by its command", () => {
	const first = draw();
	type("!pwd");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	reattach();
	draw();
	act(() => store.getState().setConnection("open"));
	emit("snapshot", { cards: [], turnRunning: false, truncated: false });
	emit("shell", { ...SHELL, state: "done", exitCode: 0 });
	settings();
	expect(value()).toBe("");
});

test("an older message with the same text in the replay is not taken for the send", () => {
	draw();
	echo("yes", "m-1");
	type("yes");
	fireEvent.keyDown(input(), { key: "Enter" });
	cleanup();
	// The host refused the second "yes" on the socket the split closed.
	const replay = reattach({ text: "yes", id: "m-1" });
	draw();
	replay();
	expect(value()).toBe("yes");
	expect(sendReason()).toBe("Wait for your last message to reach Claude.");
	echo("yes", "m-2");
	expect(value()).toBe("");
});

test("an older message of files only in the replay is not taken for a send of files only", async () => {
	draw();
	echo("", "m-1", [{ path: "old.pdf" }]);
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	expect(sent).toHaveLength(1);
	cleanup();
	const replay = reattach({ text: "", id: "m-1", attachments: [{ path: "old.pdf" }] });
	draw();
	replay();
	expect(screen.getByTestId("composer-chip")).toBeTruthy();
	expect(sendReason()).toBe("Wait for your last message to reach Claude.");
});

test("a send carried over a split that never echoes is given up after 30 seconds, leaving the draft to send again", async () => {
	const first = draw();
	type("hello");
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	vi.useFakeTimers();
	try {
		const replay = reattach("earlier");
		draw();
		replay();
		act(() => vi.advanceTimersByTime(29_999));
		expect(sendReason()).toBe("Wait for your last message to reach Claude.");
		act(() => vi.advanceTimersByTime(1));
		expect(value()).toBe("hello");
		expect(screen.getByTestId("composer-chip")).toBeTruthy();
		expect(screen.getByTestId("chat-composer-send").hasAttribute("aria-disabled")).toBe(
			false,
		);
		fireEvent.keyDown(input(), { key: "Enter" });
		expect(sent).toHaveLength(2);
	} finally {
		vi.useRealTimers();
	}
});

test("an echo inside the 30 seconds ends a carried-over send as sent, and the time running out changes nothing", async () => {
	const first = draw();
	type("hello");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	vi.useFakeTimers();
	try {
		const replay = reattach("earlier");
		draw();
		replay();
		act(() => vi.advanceTimersByTime(10_000));
		echo("hello");
		expect(value()).toBe("");
		type("next");
		fireEvent.keyDown(input(), { key: "Enter" });
		expect(sent).toHaveLength(2);
		act(() => vi.advanceTimersByTime(30_000));
		// The new send still waits for its own echo.
		expect(sendReason()).toBe("Wait for your last message to reach Claude.");
	} finally {
		vi.useRealTimers();
	}
});

test("an echo that comes while the composer is unmounted, with the same store, empties the box on remount", async () => {
	const first = draw();
	type("hello");
	paste([file("notes.pdf", "application/pdf")]);
	await screen.findByTestId("composer-chip");
	fireEvent.keyDown(input(), { key: "Enter" });
	first.unmount();
	echo("hello");
	draw();
	expect(value()).toBe("");
	expect(screen.queryByTestId("composer-chip")).toBeNull();
});

test("a new connection ends the wait for a send, leaving the draft to send again", () => {
	draw();
	act(() => store.getState().setConnection("open"));
	type("hello");
	fireEvent.keyDown(input(), { key: "Enter" });
	act(() => store.getState().setConnection("reconnecting"));
	expect(value()).toBe("hello");
	expect(screen.getByTestId("chat-composer-send").hasAttribute("aria-disabled")).toBe(
		false,
	);
});

test("long pastes keep counting across a remount, so a second gets its own name", async () => {
	const first = draw();
	pasteLines(50);
	await screen.findByTestId("composer-chip");
	first.unmount();
	draw();
	pasteLines(60, "m");
	await waitFor(() => expect(screen.getAllByTestId("composer-chip")).toHaveLength(2));
	expect(saveDroppedFile.mock.calls.map((call) => (call[3] as File).name)).toEqual([
		"pasted-text.txt",
		"pasted-text-2.txt",
	]);
});
