import type { CodingAgentTerminal } from "@portikus/contracts";
import { ToastProvider } from "@portikus/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	AgentStatusContext,
	createAgentStatusStore,
} from "../terminal/codingAgentStatus.js";
import { ChatView } from "./ChatView";
import { boxText, typeInto } from "./composerTesting.js";
import { SIDE_NOTE_CLAUDE, SIDE_NOTE_CODEX } from "./SidePanel.js";

/**
 * The side conversation's pane (SPEC.md §10.2, §25.8): opened by `/btw`
 * only from a host that lists it, fed only by `side` frames, one question
 * at a time with Stop, closed with `side.end`, back after a reload, and
 * the keyboard moved in and back out.
 */

const WORKSPACE = "22222222-2222-4222-8222-222222222222";
const PROJECT = "33333333-3333-4333-8333-333333333333";
const TERMINAL = "11111111-1111-4111-8111-111111111111";

class FakeSocket {
	static all: FakeSocket[] = [];
	static OPEN = 1;
	readyState = 0;
	sent: { type: string; text?: string }[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: { code: number }) => void) | null = null;
	constructor(public url: string) {
		FakeSocket.all.push(this);
	}
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close() {}
}

let seq = 0;

function latest(): FakeSocket {
	const socket = FakeSocket.all.at(-1);
	if (!socket) throw new Error("no socket");
	return socket;
}

function frame(data: object) {
	act(() => latest().onmessage?.({ data: JSON.stringify(data) }));
}

function emit(type: string, body: Record<string, unknown> = {}) {
	frame({ type, sessionId: TERMINAL, seq: seq++, ...body });
}

/** One frame of the side conversation, numbered on its own sequence. */
function side(n: number, type: string, body: Record<string, unknown> = {}) {
	frame({
		type: "side",
		sessionId: TERMINAL,
		event: { type, sessionId: TERMINAL, seq: n, ...body },
	});
}

const sideSent = () =>
	latest().sent.filter((message) => message.type.startsWith("side."));

beforeEach(() => {
	seq = 0;
	FakeSocket.all = [];
	vi.stubGlobal("WebSocket", FakeSocket);
	// jsdom has no layout; the editor scrolls a choice into view through these.
	Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
	Range.prototype.getBoundingClientRect = () => new DOMRect();
	Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

function draw({
	agent = "claude",
	btw = true,
	title,
}: {
	agent?: "claude" | "codex";
	btw?: boolean;
	title?: string;
} = {}) {
	const status = createAgentStatusStore(() => true);
	if (title) {
		status.update(
			[{ terminalId: TERMINAL, title } as unknown as CodingAgentTerminal],
			true,
		);
	}
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<AgentStatusContext.Provider value={status}>
					<ChatView
						workspaceId={WORKSPACE}
						projectId={PROJECT}
						terminalId={TERMINAL}
						visible={true}
						focused={false}
						onLeave={() => {}}
					/>
				</AgentStatusContext.Provider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	act(() => {
		latest().readyState = 1;
		latest().onopen?.();
	});
	emit("snapshot", { cards: [], turnRunning: false, truncated: false });
	emit("settings", { agent, model: "opus", effort: "medium", mode: "default" });
	emit("commands", {
		commands: btw
			? [{ name: "btw", description: "Ask a side question", terminalOnly: false }]
			: [],
	});
}

const composer = () => screen.getByTestId("chat-composer-input");

/** Type into the chat's message box and send it as typed. */
function sendFromChat(text: string) {
	act(() => composer().focus());
	typeInto(composer(), text);
	fireEvent.keyDown(composer(), { key: "Escape" });
	fireEvent.keyDown(composer(), { key: "Enter" });
}

function sideBox(): HTMLTextAreaElement {
	return screen.getByTestId("side-composer") as HTMLTextAreaElement;
}

function askFromSide(text: string) {
	act(() => sideBox().focus());
	fireEvent.change(sideBox(), { target: { value: text } });
	fireEvent.keyDown(sideBox(), { key: "Enter" });
}

test("/btw opens a labelled side pane named for the chat, with the keyboard in its box", () => {
	draw({ title: "Fix the parser" });
	expect(screen.queryByTestId("side-panel")).toBeNull();
	sendFromChat("/btw");
	const panel = screen.getByRole("region", { name: "Side: Fix the parser" });
	expect(panel.dataset.testid).toBe("side-panel");
	expect(document.activeElement).toBe(sideBox());
	expect(sideSent()).toEqual([]);
	// The chat's own conversation never saw it.
	expect(latest().sent.filter((message) => message.type === "send")).toEqual([]);
	expect(within(panel).getByTestId("side-empty").textContent).toContain(
		"Ask a quick question",
	);
	expect(panel.querySelector(".pk-side-note")?.textContent).toBe(
		SIDE_NOTE_CLAUDE("Claude"),
	);
	expect(panel.textContent).toContain("without tools, and can't change your files");
	// Claude's side questions run with no tools, so the note never says a tool can run.
	expect(panel.textContent).not.toContain("can still run");
	// Ask stays focusable on an empty box and says why it does nothing.
	const ask = screen.getByTestId("side-send");
	expect(ask.getAttribute("aria-disabled")).toBe("true");
	const why = document.getElementById(ask.getAttribute("aria-describedby") ?? "");
	expect(why?.textContent).toBe("Type a side question first.");
	fireEvent.change(sideBox(), { target: { value: "why?" } });
	expect(ask.getAttribute("aria-disabled")).toBeNull();
});

test("the composer's Side question button opens the pane with the keyboard in its box, and sends nothing", () => {
	draw();
	const button = screen.getByRole("button", { name: "Side question" });
	// First of the composer's actions, where the microphone follows it (the browser test checks that).
	expect(button.closest(".pk-composer-actions")?.querySelector("button")).toBe(button);
	expect(screen.queryByTestId("side-panel")).toBeNull();
	act(() => button.click());
	expect(screen.getByTestId("side-panel")).toBeTruthy();
	expect(document.activeElement).toBe(sideBox());
	// Already open, it gives the keyboard back to the side box.
	act(() => composer().focus());
	act(() => button.click());
	expect(document.activeElement).toBe(sideBox());
	const asked = latest().sent.filter(
		(message) => message.type === "send" || message.type.startsWith("side."),
	);
	expect(asked).toEqual([]);
});

test("no Side question button without btw", () => {
	draw({ btw: false });
	expect(screen.queryByRole("button", { name: "Side question" })).toBeNull();
	// It comes once the host lists the command.
	emit("commands", {
		commands: [
			{ name: "btw", description: "Ask a side question", terminalOnly: false },
		],
	});
	expect(screen.getByRole("button", { name: "Side question" })).toBeTruthy();
});

test("an untitled chat is named for its agent's tab", () => {
	draw();
	sendFromChat("/btw");
	expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
		"Side: Claude Code (GUI)",
	);
});

test("/btw with a question asks it, and the keyboard waits on Stop until the answer", () => {
	draw();
	sendFromChat("/btw why is the build slow?");
	expect(sideSent()).toEqual([{ type: "side.ask", text: "why is the build slow?" }]);
	expect(sideBox().disabled).toBe(true);
	// The disabled box says why (SPEC.md §25.8).
	const wait = document.getElementById(
		sideBox().getAttribute("aria-describedby") ?? "",
	);
	expect(wait?.textContent).toContain("Wait for the answer");
	expect(document.activeElement).toBe(screen.getByTestId("side-stop"));
	side(0, "snapshot", { cards: [], turnRunning: true, truncated: false });
	side(1, "turn.started", { at: 1000 });
	side(2, "message", { id: "q", role: "user", markdown: "why is the build slow?" });
	side(3, "text.delta", { messageId: "a", text: "The tests run twice." });
	const panel = screen.getByTestId("side-panel");
	expect(panel.textContent).toContain("The tests run twice.");
	expect(screen.getByTestId("side-announcer").textContent).toBe(
		"The side question is running.",
	);
	// The side conversation never enters the chat's own log.
	expect(screen.getByTestId("chat-scroll").textContent).not.toContain(
		"The tests run twice.",
	);
	side(4, "turn.finished", { at: 2000, status: "done" });
	expect(screen.getByTestId("side-announcer").textContent).toBe("Side answer ready.");
	expect(screen.queryByTestId("side-stop")).toBeNull();
	expect(sideBox().disabled).toBe(false);
	expect(document.activeElement).toBe(sideBox());
});

test("the side box asks one question at a time, and Stop stops it", () => {
	draw();
	sendFromChat("/btw");
	askFromSide("  What does fold.ts do?  ");
	expect(sideSent()).toEqual([{ type: "side.ask", text: "What does fold.ts do?" }]);
	expect(sideBox().value).toBe("");
	// Send says why it waits, and stays in reach.
	const send = screen.getByTestId("side-send");
	expect(send.getAttribute("aria-disabled")).toBe("true");
	side(0, "snapshot", { cards: [], turnRunning: true, truncated: false });
	side(1, "turn.started", { at: 1000 });
	fireEvent.click(send);
	fireEvent.click(screen.getByRole("button", { name: "Stop the side question" }));
	expect(sideSent()).toEqual([
		{ type: "side.ask", text: "What does fold.ts do?" },
		{ type: "side.stop" },
	]);
	side(2, "turn.finished", { at: 1500, status: "interrupted" });
	expect(screen.getByTestId("side-announcer").textContent).toBe(
		"The side question was stopped.",
	);
	// A blank question is not sent.
	askFromSide("   ");
	expect(sideSent()).toHaveLength(2);
});

test("a question over the limit is not sent and says so", () => {
	draw();
	sendFromChat("/btw");
	askFromSide("x".repeat(4001));
	expect(sideSent()).toEqual([]);
	expect(
		within(screen.getByTestId("side-panel")).getByRole("alert").textContent,
	).toContain("4,001 characters");
	expect(sideBox().getAttribute("aria-invalid")).toBe("true");
});

test("/btw while a side question runs is refused in the chat's box", () => {
	draw();
	sendFromChat("/btw first?");
	sendFromChat("/btw second?");
	expect(sideSent()).toEqual([{ type: "side.ask", text: "first?" }]);
	const box = composer().closest("form") as HTMLElement;
	expect(within(box).getByRole("alert").textContent).toContain(
		"A side question is still running.",
	);
	expect(boxText(composer())).toBe("/btw second?");
});

test("Close sends side.end, forgets the conversation and puts the keyboard back in the chat's box", () => {
	draw();
	sendFromChat("/btw why?");
	side(0, "snapshot", { cards: [], turnRunning: true, truncated: false });
	side(1, "message", { id: "q", role: "user", markdown: "why?" });
	fireEvent.click(screen.getByTestId("side-close"));
	expect(sideSent()).toEqual([
		{ type: "side.ask", text: "why?" },
		{ type: "side.end" },
	]);
	expect(screen.queryByTestId("side-panel")).toBeNull();
	expect(document.activeElement).toBe(composer());
});

test("the host's replay after a reload reopens the pane with its conversation, leaving the keyboard alone", () => {
	draw();
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	side(1, "message", { id: "q", role: "user", markdown: "Earlier question" });
	side(2, "message", { id: "a", role: "assistant", markdown: "Earlier answer" });
	const panel = screen.getByTestId("side-panel");
	expect(panel.textContent).toContain("Earlier answer");
	expect(document.activeElement).not.toBe(sideBox());
	// The chat's snapshot on a new socket to the same host session keeps it.
	emit("snapshot", { cards: [], turnRunning: false, truncated: false });
	expect(screen.getByTestId("side-panel").textContent).toContain("Earlier answer");
});

test("the host's end of the side conversation, as another browser closes it, closes the pane here", () => {
	draw();
	sendFromChat("/btw why?");
	side(0, "snapshot", { cards: [], turnRunning: true, truncated: false });
	side(1, "turn.started", { at: 1000 });
	side(2, "message", { id: "q", role: "user", markdown: "why?" });
	// An idle snapshot alone starts a replay and closes nothing.
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	expect(screen.getByTestId("side-panel")).toBeTruthy();
	frame({
		type: "side",
		sessionId: TERMINAL,
		ended: true,
		event: {
			type: "snapshot",
			sessionId: TERMINAL,
			seq: 0,
			cards: [],
			turnRunning: false,
			truncated: false,
		},
	});
	expect(screen.queryByTestId("side-panel")).toBeNull();
});

test("a replay after a reconnect does not speak a finished answer again", () => {
	draw();
	sendFromChat("/btw why?");
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	side(1, "turn.started", { at: 1000 });
	side(2, "message", { id: "q", role: "user", markdown: "why?" });
	side(3, "turn.finished", { at: 1500, status: "done" });
	const announcer = screen.getByTestId("side-announcer");
	expect(announcer.textContent).toBe("Side answer ready.");
	const spoken: string[] = [];
	const watch = new MutationObserver(() => spoken.push(announcer.textContent ?? ""));
	watch.observe(announcer, { childList: true, characterData: true, subtree: true });
	emit("snapshot", { cards: [], turnRunning: false, truncated: false });
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	side(1, "turn.started", { at: 1000 });
	side(2, "message", { id: "q", role: "user", markdown: "why?" });
	side(3, "turn.finished", { at: 1500, status: "done" });
	watch.disconnect();
	expect(announcer.textContent).toBe("Side answer ready.");
	expect(spoken).toEqual([]);
});

test("a failed side question shows the host's answer and frees the box", () => {
	draw();
	sendFromChat("/btw why?");
	side(0, "snapshot", { cards: [], turnRunning: true, truncated: false });
	side(1, "turn.started", { at: 1000 });
	side(2, "message", { id: "q", role: "user", markdown: "why?" });
	side(3, "message", {
		id: "e",
		role: "assistant",
		markdown: "That side question did not get an answer. Try again.",
	});
	side(4, "turn.finished", { at: 1500, status: "error" });
	expect(screen.getByTestId("side-panel").textContent).toContain(
		"did not get an answer",
	);
	expect(screen.getByTestId("side-announcer").textContent).toBe(
		"The side question failed.",
	);
	expect(sideBox().disabled).toBe(false);
});

test("a Codex chat promises it can't change files and that read-only-marked tools can still run", () => {
	draw({ agent: "codex" });
	sendFromChat("/btw");
	const panel = screen.getByTestId("side-panel");
	expect(panel.querySelector(".pk-side-note")?.textContent).toBe(
		SIDE_NOTE_CODEX("Codex"),
	);
	expect(panel.textContent).toContain("can't change your files");
	expect(panel.textContent).toContain(
		"Tools that their own server marks read-only can still run here.",
	);
	// Not simply "read-only".
	expect(panel.textContent).not.toContain("may run read-only commands");
});

test("a host that does not list btw gets no side pane and no side message", () => {
	draw({ btw: false });
	sendFromChat("/btw why?");
	expect(screen.queryByTestId("side-panel")).toBeNull();
	expect(sideSent()).toEqual([]);
});

/** A finished side answer, so its Copy button is in the log. */
function answered() {
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	side(1, "turn.started", { at: 1000 });
	side(2, "message", { id: "q", role: "user", markdown: "why?" });
	side(3, "message", { id: "a", role: "assistant", markdown: "Because." });
	side(4, "turn.finished", { at: 1500, status: "done" });
}

function copyInAnswer(): HTMLElement {
	const copies = within(screen.getByTestId("side-scroll")).getAllByRole("button", {
		name: "Copy message",
	});
	return copies[copies.length - 1] as HTMLElement;
}

test("a replay that empties the log moves the keyboard from a side answer's Copy to the side box", () => {
	draw();
	sendFromChat("/btw why?");
	answered();
	act(() => copyInAnswer().focus());
	expect(document.activeElement).toBe(copyInAnswer());
	// A reconnect: the host replays from an empty snapshot, so the list is gone.
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	expect(screen.getByTestId("side-empty")).toBeTruthy();
	expect(document.activeElement).toBe(sideBox());
});

test("a replay that empties the log while a question runs moves the keyboard to Stop", () => {
	draw();
	sendFromChat("/btw why?");
	answered();
	act(() => copyInAnswer().focus());
	side(0, "snapshot", { cards: [], turnRunning: true, truncated: false });
	expect(document.activeElement).toBe(screen.getByTestId("side-stop"));
});

test("a replay leaves the keyboard alone when it was not in the side log", () => {
	draw();
	sendFromChat("/btw why?");
	answered();
	act(() => composer().focus());
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	expect(document.activeElement).toBe(composer());
	// Nor does it pull the keyboard back after the student left the log by Tab.
	answered();
	act(() => copyInAnswer().focus());
	act(() => sideBox().focus());
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	expect(document.activeElement).toBe(sideBox());
});

test("a replay does not pull the keyboard back after a click left the log for the page", () => {
	draw();
	sendFromChat("/btw why?");
	answered();
	act(() => copyInAnswer().focus());
	// A click on bare page leaves nothing focused, with no new target.
	fireEvent.pointerDown(document.body);
	act(() => (document.activeElement as HTMLElement).blur());
	side(0, "snapshot", { cards: [], turnRunning: false, truncated: false });
	expect(document.activeElement).toBe(document.body);
});

test("a later message does not pull the keyboard in when the focused answer is still there", () => {
	draw();
	sendFromChat("/btw why?");
	answered();
	act(() => copyInAnswer().focus());
	// Focus is lost some other way, such as the window losing it, with no click.
	act(() => (document.activeElement as HTMLElement).blur());
	side(5, "message", { id: "b", role: "assistant", markdown: "Also this." });
	expect(document.activeElement).toBe(document.body);
});
