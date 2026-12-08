import type { AssistantStatus } from "@portikus/contracts";
import {
	act,
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setStepUpPrompt } from "../api/stepUpPrompt.js";
import { FakeWebSocket, json, renderApp, stubFetch, USER } from "../test-utils.js";
import { useAssistant } from "./AssistantContext.js";

const ADMIN = {
	...USER,
	id: "33333333-3333-4333-8333-333333333333",
	displayName: "Carol Admin",
	role: "administrator" as const,
};
const CONVERSATION_ID = "44444444-4444-4444-8444-444444444444";
const OLDER_ID = "55555555-5555-4555-8555-555555555555";

function summary(id: string, title: string, lastActiveAt: string) {
	return {
		id,
		title,
		courseId: null,
		context: null,
		readOnly: false,
		tokensUsed: 0,
		createdAt: "2026-11-01T00:00:00.000Z",
		lastActiveAt,
	};
}

/** A socket that records what the page sends and lets the test push frames in. */
class Socket extends FakeWebSocket {
	sent: unknown[] = [];
	override send(data?: unknown) {
		this.sent.push(JSON.parse(String(data)));
	}
	open() {
		this.readyState = 1;
		this.onopen?.();
	}
	push(frame: Record<string, unknown>) {
		this.onmessage?.({
			data: JSON.stringify({ sessionId: CONVERSATION_ID, ...frame }),
		});
	}
}

function lastSocket(): Socket {
	const socket = FakeWebSocket.last;
	if (!(socket instanceof Socket)) throw new Error("no socket");
	return socket;
}

interface Server {
	status: AssistantStatus;
	conversations: ReturnType<typeof summary>[];
	created: unknown[];
	deleted: string[];
	createStatus?: number;
}

function stubServer(server: Server, user: typeof ADMIN | typeof USER = ADMIN) {
	return stubFetch((url, init) => {
		const method = init?.method ?? "GET";
		if (url === "/auth/me") return json(200, user);
		if (url === "/admin/root-shell") return json(200, { enabled: false });
		if (url === "/assistant/status") return json(200, server.status);
		if (url === "/assistant/conversations" && method === "POST") {
			if (server.createStatus) {
				return json(server.createStatus, {
					code: "AI_NOT_ENABLED",
					message: "The built-in AI is switched off.",
					reason: "off",
				});
			}
			server.created.push(JSON.parse(String(init?.body)));
			const made = summary(CONVERSATION_ID, "", "2026-11-15T10:00:00.000Z");
			server.conversations = [made, ...server.conversations];
			return json(201, made);
		}
		if (url === "/assistant/conversations") {
			return json(200, { conversations: server.conversations });
		}
		if (url.startsWith("/assistant/conversations/") && method === "DELETE") {
			const id = url.split("/").at(-1) ?? "";
			server.deleted.push(id);
			server.conversations = server.conversations.filter((one) => one.id !== id);
			return json(204, null);
		}
		return json(404, { error: "not stubbed" });
	});
}

function server(overrides: Partial<Server> = {}): Server {
	return {
		status: { enabled: true, reason: null },
		conversations: [],
		created: [],
		deleted: [],
		...overrides,
	};
}

beforeEach(() => {
	FakeWebSocket.all = [];
	FakeWebSocket.last = null;
	vi.stubGlobal("WebSocket", Socket);
	vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 0));
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

async function openPanel() {
	const button = await screen.findByRole("button", { name: "Assistant" });
	fireEvent.click(button);
	const panel = await screen.findByRole("complementary", { name: "Assistant" });
	return { button, panel };
}

test("the Assistant button opens the panel with focus inside, and Escape closes it back to the button", async () => {
	stubServer(server());
	renderApp("/admin/users");
	const { button, panel } = await openPanel();
	expect(button.getAttribute("aria-expanded")).toBe("true");
	expect(document.activeElement).toBe(
		within(panel).getByRole("heading", { name: "Assistant" }),
	);
	await within(panel).findByTestId("assistant-empty");

	fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
	await waitFor(() => expect(screen.queryByTestId("assistant-panel")).toBeNull());
	await waitFor(() => expect(document.activeElement).toBe(button));
	expect(button.getAttribute("aria-expanded")).toBe("false");
});

test("the close button closes the panel and returns focus", async () => {
	stubServer(server());
	renderApp("/admin/users");
	const { button, panel } = await openPanel();
	fireEvent.click(within(panel).getByRole("button", { name: "Close the assistant" }));
	await waitFor(() => expect(document.activeElement).toBe(button));
});

test("conversations are listed newest first and one is deleted behind a confirm", async () => {
	const state = server({
		conversations: [
			summary(OLDER_ID, "Older question", "2026-11-10T10:00:00.000Z"),
			summary(CONVERSATION_ID, "Newer question", "2026-11-14T10:00:00.000Z"),
		],
	});
	stubServer(state);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	const rows = await within(panel).findAllByTestId("assistant-conversation");
	expect(rows.map((row) => row.textContent?.slice(0, 14))).toEqual([
		"Newer question",
		"Older question",
	]);

	fireEvent.click(
		within(rows[1] as HTMLElement).getByRole("button", {
			name: "Delete Older question",
		}),
	);
	const confirm = await screen.findByTestId("assistant-delete-confirm");
	fireEvent.click(within(confirm).getByRole("button", { name: "Delete conversation" }));
	await waitFor(() => expect(state.deleted).toEqual([OLDER_ID]));
	await waitFor(() =>
		expect(within(panel).getAllByTestId("assistant-conversation")).toHaveLength(1),
	);
	// Escape in a confirm closes only the confirm, never the panel.
	fireEvent.click(within(panel).getByRole("button", { name: "Delete Newer question" }));
	const again = await screen.findByTestId("assistant-delete-confirm");
	fireEvent.keyDown(again, { key: "Escape" });
	await waitFor(() =>
		expect(screen.queryByTestId("assistant-delete-confirm")).toBeNull(),
	);
	expect(screen.getByTestId("assistant-panel")).toBeTruthy();
	expect(state.deleted).toEqual([OLDER_ID]);
});

test("a turn runs end to end over the socket: ask, a read tool, a change card, approve, a reply", async () => {
	const state = server();
	stubServer(state);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(
		await within(panel).findByRole("button", { name: "New conversation" }),
	);
	await waitFor(() => expect(state.created).toEqual([{}]));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	expect(socket.url).toMatch(
		new RegExp(`/assistant/conversations/${CONVERSATION_ID}/socket$`),
	);

	act(() => {
		socket.open();
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [],
			turnRunning: false,
			truncated: false,
		});
	});
	await within(panel).findByTestId("assistant-conv-empty");
	expect(within(panel).getByTestId("assistant-note").textContent).toMatch(
		/kept 30 days and only you can see them/,
	);

	const box = within(panel).getByRole("textbox", { name: "Message the assistant" });
	fireEvent.change(box, { target: { value: "Who is signed in?" } });
	// Shift+Enter is a new line, not a send.
	fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
	expect(socket.sent).toEqual([]);
	fireEvent.keyDown(box, { key: "Enter" });
	expect(socket.sent).toEqual([
		{ type: "send", text: "Who is signed in?", attachments: [] },
	]);
	expect((box as HTMLTextAreaElement).value).toBe("");

	act(() => {
		socket.push({
			type: "message",
			seq: 1,
			id: "m1",
			role: "user",
			markdown: "Who is signed in?",
		});
		socket.push({ type: "turn.started", seq: 2, at: Date.now() });
		socket.push({
			type: "tool.started",
			seq: 3,
			id: "t1",
			name: "users_list",
			title: "List users",
			input: {},
		});
	});
	expect(screen.getByTestId("assistant-announcer").textContent).toBe(
		"The assistant is working.",
	);
	// Stop takes Send's place while the turn runs.
	fireEvent.click(within(panel).getByRole("button", { name: "Stop" }));
	expect(socket.sent.at(-1)).toEqual({ type: "interrupt" });

	act(() => {
		socket.push({ type: "tool.finished", seq: 4, id: "t1", isError: false });
		socket.push({
			type: "tool.started",
			seq: 5,
			id: "t2",
			name: "users_disable",
			title: "Disable a user",
			input: { userId: "u1" },
		});
		socket.push({
			type: "permission.requested",
			seq: 6,
			id: "t2",
			toolName: "users_disable",
			title: "Disable a user's account",
			input: { userId: "u1" },
			risk: "change",
			options: [
				{ id: "allow", label: "Allow", decision: "allowed" },
				{ id: "deny", label: "Deny", decision: "denied" },
			],
		});
	});
	const card = await within(panel).findByTestId("approval-card");
	expect(within(card).getByRole("heading").textContent).toBe(
		"Disable a user's account",
	);
	expect(screen.getByTestId("assistant-announcer").textContent).toBe(
		"Approval needed: Disable a user's account.",
	);
	// The new card takes the keyboard at its heading, so it is read before its buttons.
	expect(document.activeElement).toBe(within(card).getByRole("heading"));
	fireEvent.click(within(card).getByRole("button", { name: "Approve" }));
	expect(socket.sent.at(-1)).toEqual({
		type: "permission.answer",
		id: "t2",
		optionId: "allow",
	});

	act(() => {
		socket.push({ type: "card.resolved", seq: 7, id: "t2", decision: "allowed" });
		socket.push({ type: "tool.finished", seq: 8, id: "t2", isError: false });
		socket.push({
			type: "message",
			seq: 9,
			id: "m2",
			role: "assistant",
			markdown: "Carol is signed in.",
		});
		socket.push({ type: "turn.finished", seq: 10, status: "done", at: Date.now() });
	});
	expect(await within(panel).findByText("Carol is signed in.")).toBeTruthy();
	// The reply is the assistant's, never a coding agent's.
	const bylines = [...panel.querySelectorAll(".pk-chat-author")].map(
		(one) => one.textContent,
	);
	expect(bylines.length).toBeGreaterThan(0);
	expect(new Set(bylines)).toEqual(new Set(["Assistant"]));
	expect(within(panel).getByTestId("approval-outcome").textContent).toBe("Approved");
	expect(screen.getByTestId("assistant-announcer").textContent).toBe(
		"The assistant replied.",
	);
});

test("a destructive card sends the typed confirmation; a denial shows the outcome", async () => {
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Clean up", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(await within(panel).findByRole("button", { name: /^Clean up/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	const destructive = {
		type: "permission",
		toolName: "users_delete",
		title: "Delete a user",
		input: { userId: "u1" },
		risk: "destructive",
		confirmText: "users_delete",
		options: [
			{ id: "allow", label: "Allow", decision: "allowed" },
			{ id: "deny", label: "Deny", decision: "denied" },
		],
	};
	act(() => {
		socket.open();
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [
				{ ...destructive, id: "d1" },
				{ ...destructive, id: "d2" },
			],
			turnRunning: true,
			truncated: false,
		});
	});
	const card = await within(panel).findByTestId("approval-card");
	expect(within(card).getByText("1 more waiting")).toBeTruthy();
	const approve = within(card).getByRole("button", {
		name: "Approve",
	}) as HTMLButtonElement;
	expect(approve.getAttribute("aria-disabled")).toBe("true");
	fireEvent.change(within(card).getByLabelText("Type users_delete to approve"), {
		target: { value: "users_delete" },
	});
	fireEvent.click(approve);
	expect(socket.sent.at(-1)).toEqual({
		type: "permission.answer",
		id: "d1",
		optionId: "allow",
		confirmation: "users_delete",
	});

	act(() =>
		socket.push({ type: "card.resolved", seq: 1, id: "d1", decision: "allowed" }),
	);
	const next = await within(panel).findByTestId("approval-card");
	await waitFor(() => expect(next.getAttribute("data-decision")).toBeNull());
	fireEvent.click(within(panel).getByRole("button", { name: "Deny" }));
	expect(socket.sent.at(-1)).toEqual({
		type: "permission.answer",
		id: "d2",
		optionId: "deny",
	});
	act(() =>
		socket.push({ type: "card.resolved", seq: 2, id: "d2", decision: "denied" }),
	);
	expect((await within(panel).findByTestId("approval-outcome")).textContent).toBe(
		"Denied",
	);
});

test("an administrator sees why the assistant is off and a link to the AI settings", async () => {
	stubServer(server({ status: { enabled: false, reason: "no-key" } }));
	renderApp("/admin/users");
	const { panel } = await openPanel();
	const off = await within(panel).findByTestId("assistant-off");
	expect(off.textContent).toMatch(/no AI key/);
	expect(
		within(off).getByRole("link", { name: "AI settings" }).getAttribute("href"),
	).toBe("/admin/ai");
	expect(within(panel).queryByRole("button", { name: "New conversation" })).toBeNull();
});

test("a start the server refuses as not enabled shows the plain line", async () => {
	stubServer(server({ createStatus: 409 }));
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(
		await within(panel).findByRole("button", { name: "New conversation" }),
	);
	const off = await within(panel).findByTestId("assistant-off");
	expect(off.textContent).toMatch(/switched off/);
});

function Diagnose() {
	const assistant = useAssistant();
	return (
		<button
			type="button"
			onClick={() => assistant.open({ context: { kind: "health" } })}
		>
			Diagnose
		</button>
	);
}

test("useAssistant().open with a context opens the panel and starts a conversation about it", async () => {
	const { AssistantProvider } = await import("./AssistantContext.js");
	const { AssistantPanel } = await import("./AssistantPanel.js");
	const { renderWithQuery } = await import("../test-utils.js");
	const state = server();
	stubServer(state);
	renderWithQuery(
		<AssistantProvider>
			<Diagnose />
			<AssistantPanel courseId="66666666-6666-4666-8666-666666666666" />
		</AssistantProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Diagnose" }));
	await waitFor(() =>
		expect(state.created).toEqual([
			{ context: { kind: "health" }, courseId: "66666666-6666-4666-8666-666666666666" },
		]),
	);
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
});

test("after a card is answered the keyboard stays in the panel, and Escape still closes it", async () => {
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Restart", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { button, panel } = await openPanel();
	fireEvent.click(await within(panel).findByRole("button", { name: /^Restart/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	act(() => {
		socket.open();
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [
				{
					type: "permission",
					id: "c1",
					toolName: "workspaces.restart",
					title: "Restart a workspace",
					input: {},
					risk: "change",
					options: [
						{ id: "allow", label: "Allow", decision: "allowed" },
						{ id: "deny", label: "Deny", decision: "denied" },
					],
				},
			],
			turnRunning: true,
			truncated: false,
		});
	});
	const approve = await within(panel).findByRole("button", { name: "Approve" });
	expect(document.activeElement).toBe(
		within(panel).getByRole("heading", { name: "Restart a workspace" }),
	);
	approve.focus();
	fireEvent.click(approve);
	act(() =>
		socket.push({ type: "card.resolved", seq: 1, id: "c1", decision: "allowed" }),
	);
	await within(panel).findByTestId("approval-outcome");
	expect(document.activeElement).toBe(
		within(panel).getByRole("textbox", { name: "Message the assistant" }),
	);

	// Focus lost to the page body after a click inside the panel still counts as the panel.
	fireEvent.pointerDown(within(panel).getByTestId("approval-outcome"));
	(document.activeElement as HTMLElement).blur();
	expect(document.activeElement).toBe(document.body);
	fireEvent.keyDown(document.body, { key: "Escape" });
	await waitFor(() => expect(screen.queryByTestId("assistant-panel")).toBeNull());
	await waitFor(() => expect(document.activeElement).toBe(button));
});

test("an approval the server refused for a step-up, then cancelled, is announced as not approved", async () => {
	setStepUpPrompt(async () => false);
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Restart", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(await within(panel).findByRole("button", { name: /^Restart/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	act(() => {
		socket.open();
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [
				{
					type: "permission",
					id: "c1",
					toolName: "workspaces.restart",
					title: "Restart a workspace",
					input: {},
					risk: "change",
					options: [
						{ id: "allow", label: "Allow", decision: "allowed" },
						{ id: "deny", label: "Deny", decision: "denied" },
					],
				},
			],
			turnRunning: true,
			truncated: false,
		});
	});
	fireEvent.click(await within(panel).findByRole("button", { name: "Approve" }));
	act(() =>
		socket.push({
			type: "error",
			message: "Confirm it's you first.",
			code: "STEP_UP_REQUIRED",
		}),
	);
	const announcer = screen.getByTestId("assistant-announcer");
	expect(announcer.getAttribute("aria-live")).toBe("polite");
	await waitFor(() =>
		expect(announcer.textContent).toBe(
			"Not approved. Approve again when you are ready to confirm it's you.",
		),
	);
	// The card shows the words as plain text; its own alert stays empty so they are not read twice.
	const card = within(panel).getByTestId("approval-card");
	expect(within(card).getByTestId("approval-notice").textContent).toBe(
		"Not approved. Approve again when you are ready to confirm it's you.",
	);
	expect(within(card).getByRole("alert").textContent).toBe("");
	// Answering again clears it.
	fireEvent.click(await within(panel).findByRole("button", { name: "Approve" }));
	await waitFor(() => expect(announcer.textContent).not.toContain("Not approved"));
	expect(within(card).queryByTestId("approval-notice")).toBeNull();
	setStepUpPrompt(null);
});

const RESTART_CARD = {
	type: "permission",
	id: "c1",
	toolName: "workspaces.restart",
	title: "Restart a workspace",
	input: {},
	risk: "change",
	options: [
		{ id: "allow", label: "Allow", decision: "allowed" },
		{ id: "deny", label: "Deny", decision: "denied" },
	],
	untrustedNote: true,
	expiresAt: Date.now() + 30 * 60_000,
};

async function openRestartCard() {
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Restart", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(await within(panel).findByRole("button", { name: /^Restart/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	act(() => {
		socket.open();
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [RESTART_CARD],
			turnRunning: true,
			truncated: false,
		});
	});
	return { panel, socket };
}

test("a card proposed after reading student text carries the note (SPEC.md section 20.5)", async () => {
	const { panel } = await openRestartCard();
	expect((await within(panel).findByTestId("approval-note")).textContent).toBe(
		"Proposed after reading text that students wrote or their code produced. Check the inputs before you approve.",
	);
});

test("an approval from another sign-in is told so, and the card keeps its buttons", async () => {
	const { panel, socket } = await openRestartCard();
	fireEvent.click(await within(panel).findByRole("button", { name: "Approve" }));
	act(() =>
		socket.push({
			type: "error",
			message: "This card was shown in another sign-in. Ask again here.",
		}),
	);
	const card = await within(panel).findByTestId("approval-card");
	await waitFor(() =>
		expect(within(card).getByTestId("approval-notice").textContent).toBe(
			"This card was shown in another sign-in. Ask again here.",
		),
	);
	// The announcer is the only live region that says it; the card's alert stays empty.
	expect(within(card).getByRole("alert").textContent).toBe("");
	expect(screen.getByTestId("assistant-announcer").textContent).toBe(
		"This card was shown in another sign-in. Ask again here.",
	);
	const approve = within(card).getByRole("button", { name: "Approve" });
	expect(approve.getAttribute("aria-busy")).toBeNull();
	expect(within(card).getByRole("button", { name: "Deny" })).toBeTruthy();
});

test("a card the server closes with no decision shows that it expired", async () => {
	const { panel, socket } = await openRestartCard();
	act(() => {
		socket.push({ type: "card.resolved", seq: 1, id: "c1" });
		socket.push({
			type: "tool.output",
			seq: 2,
			id: "c1",
			part: { type: "text", text: '{"code":"EXPIRED"}' },
		});
		socket.push({ type: "tool.finished", seq: 3, id: "c1", isError: true });
	});
	const expired = await within(panel).findByTestId("approval-expired");
	await waitFor(() =>
		expect(expired.textContent).toBe(
			"This approval expired. Ask again if you still want it.",
		),
	);
	const card = within(panel).getByTestId("approval-card");
	expect(within(card).queryByRole("button", { name: "Approve" })).toBeNull();
	expect(within(card).queryByRole("button", { name: "Deny" })).toBeNull();
	expect(within(card).queryByTestId("approval-outcome")).toBeNull();
});

test("a card that lapses on the browser's clock sends focus to the message box and says so once, even after the server closes it", async () => {
	const { panel, socket } = await openRestartCard();
	const card = await within(panel).findByTestId("approval-card");
	const approve = within(card).getByRole("button", { name: "Approve" });
	approve.focus();
	// Move this card's time to now: the card is replaced by one that lapses at once.
	act(() => {
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [{ ...RESTART_CARD, expiresAt: Date.now() + 300 }],
			turnRunning: true,
			truncated: false,
		});
	});
	const fresh = await within(panel).findByRole("button", { name: "Approve" });
	fresh.focus();
	const region = await within(panel).findByTestId("approval-expired");
	await waitFor(() => expect(region.textContent).toContain("expired"));
	expect(document.activeElement).toBe(
		within(panel).getByRole("textbox", { name: "Message the assistant" }),
	);
	// The server closes the card later: the same element, not a second announcement.
	act(() => {
		socket.push({ type: "card.resolved", seq: 1, id: "c1" });
	});
	await waitFor(() =>
		expect(within(panel).getAllByTestId("approval-expired")).toHaveLength(1),
	);
	expect(within(panel).getByTestId("approval-expired")).toBe(region);
	expect(region.isConnected).toBe(true);
	expect(region.textContent).toBe(
		"This approval expired. Ask again if you still want it.",
	);
});

test("an answer held for a reconnect that never comes is shown as not sent once the connection is lost", async () => {
	setStepUpPrompt(async () => true);
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Restart", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(await within(panel).findByRole("button", { name: /^Restart/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const first = lastSocket();
	act(() => {
		first.open();
		first.push({
			type: "snapshot",
			seq: 0,
			cards: [
				{
					type: "permission",
					id: "c1",
					toolName: "workspaces.restart",
					title: "Restart a workspace",
					input: {},
					risk: "change",
					options: [
						{ id: "allow", label: "Allow", decision: "allowed" },
						{ id: "deny", label: "Deny", decision: "denied" },
					],
				},
			],
			turnRunning: true,
			truncated: false,
		});
	});
	fireEvent.click(await within(panel).findByRole("button", { name: "Approve" }));
	act(() =>
		first.push({
			type: "error",
			message: "Confirm it's you first.",
			code: "STEP_UP_REQUIRED",
		}),
	);
	// The proof reopens the socket; the new one never gets a snapshot and gives up.
	await waitFor(() => expect(FakeWebSocket.last).not.toBe(first));
	const second = lastSocket();
	await waitFor(() =>
		expect(
			within(panel).getByRole("button", { name: "Approve" }).getAttribute("aria-busy"),
		).toBe("true"),
	);
	act(() => second.onclose?.({ code: 1008 } as CloseEvent));
	const card = await within(panel).findByTestId("approval-card");
	await waitFor(() =>
		expect(within(card).getByTestId("approval-notice").textContent).toContain(
			"was not sent",
		),
	);
	expect(within(card).getByRole("alert").textContent).toBe("");
	expect(screen.getByTestId("assistant-announcer").textContent).toContain(
		"was not sent",
	);
	expect(
		within(card).getByRole("button", { name: "Approve" }).getAttribute("aria-busy"),
	).toBeNull();
	setStepUpPrompt(null);
});

test("Escape on the page outside the panel leaves it open", async () => {
	stubServer(server());
	renderApp("/admin/users");
	const { panel } = await openPanel();
	await within(panel).findByTestId("assistant-empty");
	const main = screen.getByTestId("page-admin");
	fireEvent.pointerDown(main);
	(document.activeElement as HTMLElement).blur();
	fireEvent.keyDown(document.body, { key: "Escape" });
	expect(screen.getByTestId("assistant-panel")).toBeTruthy();
});

test("opening a conversation focuses its message box, and Back returns to the row it came from", async () => {
	stubServer(
		server({
			conversations: [
				summary(OLDER_ID, "Older question", "2026-11-10T10:00:00.000Z"),
				summary(CONVERSATION_ID, "Newer question", "2026-11-14T10:00:00.000Z"),
			],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(
		await within(panel).findByRole("button", { name: /^Older question/ }),
	);
	await waitFor(() =>
		expect(document.activeElement).toBe(
			within(panel).getByRole("textbox", { name: "Message the assistant" }),
		),
	);
	fireEvent.click(within(panel).getByRole("button", { name: "All conversations" }));
	await waitFor(() =>
		expect(document.activeElement).toBe(
			within(panel).getByRole("button", { name: /^Older question/ }),
		),
	);
});

test("New conversation moves focus into the new conversation", async () => {
	stubServer(server());
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(
		await within(panel).findByRole("button", { name: "New conversation" }),
	);
	await waitFor(() =>
		expect(document.activeElement).toBe(
			within(panel).getByRole("textbox", { name: "Message the assistant" }),
		),
	);
});

test("deleting a conversation moves focus to the next row, and the last to the Conversations heading", async () => {
	stubServer(
		server({
			conversations: [
				summary(CONVERSATION_ID, "Newer question", "2026-11-14T10:00:00.000Z"),
				summary(OLDER_ID, "Older question", "2026-11-10T10:00:00.000Z"),
			],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(
		await within(panel).findByRole("button", { name: "Delete Newer question" }),
	);
	fireEvent.click(
		within(await screen.findByTestId("assistant-delete-confirm")).getByRole("button", {
			name: "Delete conversation",
		}),
	);
	await waitFor(() =>
		expect(document.activeElement).toBe(
			within(panel).getByRole("button", { name: /^Older question/ }),
		),
	);
	fireEvent.click(within(panel).getByRole("button", { name: "Delete Older question" }));
	fireEvent.click(
		within(await screen.findByTestId("assistant-delete-confirm")).getByRole("button", {
			name: "Delete conversation",
		}),
	);
	await within(panel).findByTestId("assistant-empty");
	await waitFor(() =>
		expect(document.activeElement).toBe(
			within(panel).getByRole("heading", { name: "Conversations" }),
		),
	);
});

test("where the panel covers the page, the page under it is inert until the panel closes", async () => {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: query === "(width < 56rem)",
		media: query,
		addEventListener: () => {},
		removeEventListener: () => {},
	}));
	stubServer(server());
	renderApp("/admin/users");
	const { panel } = await openPanel();
	const main = screen.getByTestId("page-admin");
	await waitFor(() => expect(main.hasAttribute("inert")).toBe(true));
	expect(
		screen.getByRole("navigation", { hidden: true }).closest("[inert]"),
	).not.toBeNull();
	expect(panel.hasAttribute("inert")).toBe(false);
	fireEvent.click(within(panel).getByRole("button", { name: "Close the assistant" }));
	await waitFor(() => expect(screen.queryByTestId("assistant-panel")).toBeNull());
	expect(main.hasAttribute("inert")).toBe(false);
	expect(document.querySelector("[inert]")).toBeNull();
});

test("beside the page, nothing is made inert", async () => {
	stubServer(server());
	renderApp("/admin/users");
	await openPanel();
	expect(document.querySelector("[inert]")).toBeNull();
});

test("a start the server refuses as not enabled is announced in the panel's status region", async () => {
	stubServer(server({ createStatus: 409 }));
	renderApp("/admin/users");
	const { panel } = await openPanel();
	const region = within(panel).getByTestId("assistant-status");
	expect(region.getAttribute("role")).toBe("status");
	expect(region.textContent).toBe("");
	fireEvent.click(
		await within(panel).findByRole("button", { name: "New conversation" }),
	);
	await waitFor(() => expect(region.textContent).toMatch(/switched off/));
	// The same element, mounted all along, so the change is read out.
	expect(within(panel).getByTestId("assistant-status")).toBe(region);
});

test("a lost connection is said in the panel's status region", async () => {
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Lost", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	const region = within(panel).getByTestId("assistant-status");
	fireEvent.click(await within(panel).findByRole("button", { name: /^Lost/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	act(() => socket.onclose?.({ code: 4404 } as CloseEvent));
	await waitFor(() => expect(region.textContent).toMatch(/no longer exists/));
	expect(
		within(panel).getByTestId("assistant-connection").getAttribute("role"),
	).toBeNull();
});

test("opening an old conversation does not announce its history; a later reply is announced", async () => {
	stubServer(
		server({
			conversations: [summary(CONVERSATION_ID, "Old", "2026-11-14T10:00:00.000Z")],
		}),
	);
	renderApp("/admin/users");
	const { panel } = await openPanel();
	fireEvent.click(await within(panel).findByRole("button", { name: /^Old/ }));
	await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
	const socket = lastSocket();
	act(() => {
		socket.open();
		socket.push({
			type: "snapshot",
			seq: 0,
			cards: [],
			turnRunning: false,
			truncated: false,
		});
		socket.push({ type: "turn.started", seq: 1, at: 1_000 });
		socket.push({ type: "message", seq: 2, id: "m1", role: "user", markdown: "Hi" });
		socket.push({
			type: "message",
			seq: 3,
			id: "m2",
			role: "assistant",
			markdown: "Hello",
		});
		socket.push({ type: "turn.finished", seq: 4, status: "done", at: 2_000 });
	});
	await within(panel).findByText("Hello");
	const announcer = screen.getByTestId("assistant-announcer");
	await act(() => new Promise((done) => setTimeout(done, 400)));
	expect(announcer.textContent).toBe("");
	act(() => {
		socket.push({ type: "turn.started", seq: 5, at: Date.now() });
	});
	expect(announcer.textContent).toBe("The assistant is working.");
	act(() => {
		socket.push({ type: "turn.finished", seq: 6, status: "done", at: Date.now() });
	});
	expect(announcer.textContent).toBe("The assistant replied.");
});
