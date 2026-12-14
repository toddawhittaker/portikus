import {
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	test,
} from "@playwright/test";
import { makeChatTab, scriptedChat } from "./chat-helpers";
import { expectEvenRing } from "./focus-ring-helpers";
import { expectNoViolations, terminalIds } from "./helpers";
import { FAKE_AGENT_URL } from "./ports";
import { splitChatPane } from "./split-helpers";

/**
 * A subagent's own conversation in the Claude Code (GUI) chat (SPEC.md §8.2,
 * §8.3, §10.8, §25.8): a card floating over the chat's dimmed log at every
 * pane width, inset from the pane's edges so its focus ring stays whole,
 * opened from a background Agent card or the subagent's row in the project
 * list. It is read-only and says how to pass a message on; it updates live,
 * opens a nested subagent with Back, and gives the keyboard back when Escape
 * closes it. The chat's own row closes it.
 */

/** The card's margin from the pane's edges: 1rem on a narrow pane, up to 2rem. */
const MARGIN_MIN = 16;
const MARGIN_MAX = 32;
/** The widest the card grows on a wide pane (48rem). */
const CARD_MAX = 48 * 16;

/** Open the background subagent's card from its Agent card. */
async function openBackgroundCard(view: Locator) {
	await view.getByTestId("chat-worked").locator("> summary").click();
	await view.getByTestId("chat-tool-group").locator("> summary").click();
	const card = view.locator('details[data-testid="chat-tool-toolu_bg"]');
	await card.locator("> summary").click();
	await card.getByRole("button", { name: "Show its conversation" }).click();
	const panel = view.getByRole("region", { name: "Subagent Count the routes" });
	await expect(panel.getByText("Count the routes, please.")).toBeVisible();
	return panel;
}

/** A chat in a tab split with a terminal, its subagent card open: a narrower pane. */
async function openSplit(page: Page, context: BrowserContext, width: number) {
	await page.setViewportSize({ width, height: 900 });
	const { student, project, id } = await makeChatTab(page, context);
	await scriptSubagentChat(page);
	await page.reload();
	const view = page.getByTestId(`chat-view-${id}`);
	await expect(view.getByText("Started it.")).toBeVisible({ timeout: 15_000 });
	await splitChatPane(page, id, "right", view, view.getByText("Started it."));
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(2);
	const panel = await openBackgroundCard(view);
	return { id, view, panel };
}

async function box(locator: Locator) {
	const found = await locator.boundingBox();
	if (!found) throw new Error("the element has no box");
	return found;
}

/**
 * The card floats over the log: inset from all four edges of the log's area,
 * no wider than 48rem and centred, with a border, a shadow, the log behind it
 * dimmed and out of reach, and the composer below still in view.
 */
async function expectFloatingCard(view: Locator, panel: Locator) {
	const pane = await box(view);
	const area = await box(view.locator(".pk-chat-main"));
	const card = await box(panel);
	const gaps = {
		left: card.x - area.x,
		right: area.x + area.width - (card.x + card.width),
		top: card.y - area.y,
		bottom: area.y + area.height - (card.y + card.height),
	};
	for (const gap of [gaps.top, gaps.bottom]) {
		expect(gap).toBeGreaterThanOrEqual(MARGIN_MIN - 1);
		expect(gap).toBeLessThanOrEqual(MARGIN_MAX + 1);
	}
	expect(gaps.left).toBeGreaterThanOrEqual(MARGIN_MIN - 1);
	expect(Math.abs(gaps.left - gaps.right)).toBeLessThanOrEqual(1);
	expect(card.width).toBeLessThanOrEqual(CARD_MAX + 1);
	// Inside the pane on every side.
	expect(card.x).toBeGreaterThan(pane.x);
	expect(card.x + card.width).toBeLessThan(pane.x + pane.width);
	expect(card.y).toBeGreaterThan(pane.y);
	expect(card.y + card.height).toBeLessThan(pane.y + pane.height);
	const look = await panel.evaluate((element) => {
		const style = getComputedStyle(element);
		return {
			border: style.borderLeftStyle,
			radius: Number.parseFloat(style.borderTopLeftRadius),
			shadow: style.boxShadow,
		};
	});
	expect(look.border).toBe("solid");
	expect(look.radius).toBeGreaterThan(0);
	expect(look.shadow).not.toBe("none");
	const scrim = await view
		.locator(".pk-chat-main")
		.evaluate((element) => getComputedStyle(element, "::after").backgroundColor);
	expect(scrim).not.toBe("rgba(0, 0, 0, 0)");
	await expect(view.getByTestId("chat-scroll")).toHaveAttribute("inert", "");
	await expect(view.getByTestId("chat-composer-input")).toBeVisible();
}

const SESSION = "00000000-0000-4000-8000-000000000000";
const LAUNCH_TEXT =
	"Async agent launched successfully.\nagentId: a1b2c3d4 (internal ID - do not mention to user.)";

type Send = (type: string, body?: Record<string, unknown>) => void;

/** One background Agent call, as the chat shows it. */
function agentCall(send: Send, id: string, title: string) {
	send("tool.started", {
		id,
		name: "Agent",
		title,
		input: { description: title, prompt: `${title}, please.`, run_in_background: true },
	});
	send("tool.output", { id, part: { type: "text", text: LAUNCH_TEXT } });
	send("tool.finished", { id, isError: false });
}

/**
 * The chat socket, answered by a script: one finished turn that started a
 * background subagent. Each watch gets that subagent's conversation so far;
 * `live` sends more to whoever watches it now.
 */
async function scriptSubagentChat(page: Page) {
	const watched: { type: string; toolUseId: string }[] = [];
	let toWatcher: ((toolUseId: string, type: string, body: object) => void) | null =
		null;
	await page.routeWebSocket(/\/chat$/, (ws) => {
		const send = scriptedChat(ws, SESSION);
		const seqs = new Map<string, number>();
		toWatcher = (toolUseId, type, body) => {
			const seq = seqs.get(toolUseId) ?? 0;
			seqs.set(toolUseId, seq + 1);
			send("subagent", {
				toolUseId,
				event: { type, sessionId: SESSION, seq, ...body },
			});
		};
		const sub =
			(toolUseId: string): Send =>
			(type, body = {}) =>
				toWatcher?.(toolUseId, type, body);
		send("snapshot", { cards: [], turnRunning: false, truncated: false });
		send("settings", {
			agent: "claude",
			model: "default",
			effort: "high",
			mode: "default",
		});
		const at = Date.now() - 60_000;
		send("message", { id: "u1", role: "user", markdown: "Look into the routes" });
		send("turn.started", { at });
		agentCall(send, "toolu_bg", "Count the routes");
		// A foreground subagent: its call returns the subagent's reply.
		send("tool.started", {
			id: "toolu_fg",
			name: "Agent",
			title: "Check the tests",
			input: { description: "Check the tests", prompt: "Check the tests, please." },
		});
		send("tool.output", {
			id: "toolu_fg",
			part: { type: "text", text: "All 12 pass." },
		});
		send("tool.finished", { id: "toolu_fg", isError: false });
		send("message", { id: "a1", role: "assistant", markdown: "Started it." });
		send("turn.finished", { at: at + 5_000, status: "done" });
		ws.onMessage((raw) => {
			const message = JSON.parse(String(raw)) as { type: string; toolUseId: string };
			if (!message.type.startsWith("subagent.")) return;
			watched.push(message);
			if (message.type !== "subagent.watch") return;
			const id = message.toolUseId;
			seqs.set(id, 0);
			const to = sub(id);
			if (id === "toolu_bg") {
				to("snapshot", { cards: [], turnRunning: true, truncated: false });
				to("turn.started", { at });
				to("message", { id: "p", role: "user", markdown: "Count the routes, please." });
				to("tool.started", {
					id: "toolu_ls",
					name: "Bash",
					title: "List the routes",
					input: { command: "ls src/routes", description: "List the routes" },
				});
				to("tool.output", {
					id: "toolu_ls",
					part: { type: "text", text: "a.ts\nb.ts" },
				});
				to("tool.finished", { id: "toolu_ls", isError: false });
				agentCall(to, "toolu_nested", "Read the router");
			} else if (id === "toolu_fg") {
				to("snapshot", { cards: [], turnRunning: false, truncated: false });
				to("turn.started", { at });
				to("message", { id: "fp", role: "user", markdown: "Check the tests, please." });
				to("message", { id: "fr", role: "assistant", markdown: "All 12 pass." });
				to("turn.finished", { at: at + 1_000, status: "done" });
			} else if (id === "toolu_nested") {
				to("snapshot", { cards: [], turnRunning: false, truncated: false });
				to("turn.started", { at });
				to("message", { id: "np", role: "user", markdown: "Read the router, please." });
				to("message", {
					id: "nr",
					role: "assistant",
					markdown: "The router has 2 routes.",
				});
				to("turn.finished", { at: at + 2_000, status: "done" });
			}
		});
	});
	return {
		watched,
		live: (toolUseId: string, type: string, body: object) =>
			toWatcher?.(toolUseId, type, body),
	};
}

async function setSubagentRow(
	workspaceId: string,
	terminalId: string,
	state: "working" | "finished" = "working",
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/coding-agents`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			key: workspaceId,
			terminals: [
				{
					terminalId,
					agent: "claude",
					state: "finished",
					subagents: [
						{
							id: "toolu_bg",
							type: "general-purpose",
							description: "Count the routes",
							state,
						},
					],
				},
			],
		}),
	});
	if (!response.ok) throw new Error(`the fake agent refused: ${response.status}`);
}

for (const colorScheme of ["dark", "light"] as const) {
	test.describe(`subagent view (${colorScheme})`, () => {
		test.describe.configure({ timeout: 90_000 });

		test.beforeEach(async ({ page }) => {
			await page.emulateMedia({ colorScheme });
		});

		test("the Agent card opens a live, read-only panel with nested subagents, and Escape closes it", async ({
			page,
			context,
		}) => {
			const { id } = await makeChatTab(page, context);
			const host = await scriptSubagentChat(page);
			await page.reload();
			const view = page.getByTestId(`chat-view-${id}`);
			await expect(view.getByText("Started it.")).toBeVisible({ timeout: 15_000 });

			await view.getByTestId("chat-worked").locator("> summary").click();
			// The two Agent calls in a row sit under one more disclosure.
			await view.getByTestId("chat-tool-group").locator("> summary").click();
			const card = view.locator('details[data-testid="chat-tool-toolu_bg"]');
			await card.locator("> summary").click();
			const show = card.getByRole("button", { name: "Show its conversation" });
			await show.click();

			const panel = view.getByRole("region", { name: "Subagent Count the routes" });
			await expect(panel).toBeVisible();
			await expect(panel.getByRole("heading", { level: 2 })).toBeFocused();
			await expect(panel.getByTestId("subagent-note")).toHaveText(
				"Read only. Claude Code cannot send a subagent a message; to pass one on, ask Claude in the chat below.",
			);
			// The development build mounts twice, so only the last message counts.
			await expect
				.poll(() => host.watched.at(-1))
				.toEqual({ type: "subagent.watch", toolUseId: "toolu_bg" });
			await expect(panel.getByText("Count the routes, please.")).toBeVisible();
			await expect(panel.getByTestId("chat-tool-toolu_ls")).toBeAttached();
			// The composer stays in reach below the panel.
			await expect(view.getByTestId("chat-composer-input")).toBeVisible();

			// It updates live.
			host.live("toolu_bg", "message", {
				id: "r",
				role: "assistant",
				markdown: "There are 2 routes.",
			});
			host.live("toolu_bg", "turn.finished", { at: Date.now(), status: "done" });
			await expect(panel.getByText("There are 2 routes.")).toBeVisible();
			await expect(panel.getByTestId("subagent-announcer")).toHaveText(
				"The subagent finished.",
			);
			// None of it is in the chat's own log.
			await expect(
				view.getByTestId("chat-scroll").getByText("There are 2 routes."),
			).toHaveCount(0);

			// A nested subagent opens in the same panel, and Back returns.
			// Its finished run folds its steps, as the chat folds a turn's.
			await panel.getByTestId("chat-worked").locator("> summary").click();
			const group = panel.getByTestId("chat-tool-group");
			if ((await group.count()) > 0) await group.locator("> summary").click();
			const nested = panel.locator('details[data-testid="chat-tool-toolu_nested"]');
			await nested.locator("> summary").click();
			await nested.getByRole("button", { name: "Show its conversation" }).click();
			const inner = view.getByRole("region", { name: "Subagent Read the router" });
			await expect(inner.getByText("The router has 2 routes.")).toBeVisible();
			await expect(inner.getByRole("heading", { level: 2 })).toBeFocused();
			const back = inner.getByRole("button", { name: "Back to Count the routes" });
			await back.press("Enter");
			await expect(panel.getByRole("heading", { level: 2 })).toBeFocused();
			await expect(panel.getByTestId("subagent-back")).toHaveCount(0);

			// Escape closes it and gives the keyboard back to the card's button.
			await page.keyboard.press("Escape");
			await expect(view.getByTestId("subagent-panel")).toHaveCount(0);
			await expect(show).toBeFocused();
			await expect
				.poll(() => host.watched.at(-1))
				.toEqual({
					type: "subagent.unwatch",
					toolUseId: "toolu_bg",
				});
		});

		test("a subagent waiting on its own background job stays running until its real end", async ({
			page,
			context,
		}) => {
			await page.clock.install();
			const { student, id } = await makeChatTab(page, context);
			const host = await scriptSubagentChat(page);
			await page.reload();
			const view = page.getByTestId(`chat-view-${id}`);
			await expect(view.getByText("Started it.")).toBeVisible({ timeout: 15_000 });
			await setSubagentRow(student.workspaceId, id);
			const panel = await openBackgroundCard(view);
			const status = view
				.locator('details[data-testid="chat-tool-toolu_bg"]')
				.getByTestId("chat-agent-status");

			// It starts a job in the background and stops to wait on it. The
			// host sends no end while the job runs (SPEC.md section 10.8).
			host.live("toolu_bg", "tool.started", {
				id: "toolu_sleep",
				name: "Bash",
				title: "Wait for the build",
				input: { command: "make build", run_in_background: true },
			});
			host.live("toolu_bg", "tool.finished", { id: "toolu_sleep", isError: false });
			host.live("toolu_bg", "message", {
				id: "w",
				role: "assistant",
				markdown: "Waiting on the build.",
			});
			await expect(panel.getByText("Waiting on the build.")).toBeVisible();
			await expect(panel.getByTestId("chat-working")).toBeVisible();
			await expect(panel.getByTestId("subagent-announcer")).toHaveText(
				"The subagent is working.",
			);
			await expect(status).toHaveText("Started in the background · working");
			// Still running a moment later on the page's clock: nothing ended it.
			await page.clock.runFor(1_000);
			await expect(panel.getByTestId("chat-working")).toBeVisible();

			// The job ends, the subagent resumes, and then it really finishes.
			host.live("toolu_bg", "message", {
				id: "d",
				role: "assistant",
				markdown: "The build passed.",
			});
			host.live("toolu_bg", "turn.finished", { at: Date.now(), status: "done" });
			await setSubagentRow(student.workspaceId, id, "finished");
			await expect(panel.getByText("The build passed.")).toBeVisible();
			await expect(panel.getByTestId("chat-working")).toHaveCount(0);
			await expect(panel.getByTestId("subagent-announcer")).toHaveText(
				"The subagent finished.",
			);
			await expect(status).toHaveText("Started in the background · finished");
		});

		test("a foreground Agent card opens its subagent's conversation too", async ({
			page,
			context,
		}) => {
			const { id } = await makeChatTab(page, context);
			const host = await scriptSubagentChat(page);
			await page.reload();
			const view = page.getByTestId(`chat-view-${id}`);
			await expect(view.getByText("Started it.")).toBeVisible({ timeout: 15_000 });
			await view.getByTestId("chat-worked").locator("> summary").click();
			await view.getByTestId("chat-tool-group").locator("> summary").click();
			const card = view.locator('details[data-testid="chat-tool-toolu_fg"]');
			await card.locator("> summary").click();
			// It keeps its reply, and offers the conversation behind it.
			await expect(card.getByText("All 12 pass.")).toBeVisible();
			const show = card.getByRole("button", { name: "Show its conversation" });
			await show.click();
			const panel = view.getByRole("region", { name: "Subagent Check the tests" });
			await expect(panel.getByRole("heading", { level: 2 })).toBeFocused();
			await expect(panel.getByText("Check the tests, please.")).toBeVisible();
			await expect
				.poll(() => host.watched.at(-1))
				.toEqual({ type: "subagent.watch", toolUseId: "toolu_fg" });
			await page.keyboard.press("Escape");
			await expect(show).toBeFocused();
		});

		test("a subagent's row in the project list opens its panel, and closing it lands on the Agent card", async ({
			page,
			context,
		}) => {
			const { student, id } = await makeChatTab(page, context);
			await scriptSubagentChat(page);
			await page.reload();
			const view = page.getByTestId(`chat-view-${id}`);
			await expect(view.getByText("Started it.")).toBeVisible({ timeout: 15_000 });
			await setSubagentRow(student.workspaceId, id);

			const rows = page.getByRole("list", { name: "Agents in Dashboard" });
			await rows.getByRole("link", { name: /^Count the routes/ }).click();
			const panel = view.getByRole("region", { name: "Subagent Count the routes" });
			await expect(panel.getByRole("heading", { level: 2 })).toBeFocused();
			await expect(panel.getByText("Count the routes, please.")).toBeVisible();

			await panel.getByRole("button", { name: "Close the subagent view" }).click();
			await expect(view.getByTestId("subagent-panel")).toHaveCount(0);
			const card = view.locator('details[data-testid="chat-tool-toolu_bg"]');
			await expect(card).toHaveJSProperty("open", true);
			await expect(card.locator("> summary")).toBeFocused();
		});
		test("in a wide pane the card floats centred over the dimmed log, and the chat's row closes it", async ({
			page,
			context,
		}) => {
			await page.setViewportSize({ width: 1600, height: 900 });
			const { student, id } = await makeChatTab(page, context);
			await scriptSubagentChat(page);
			await page.reload();
			const view = page.getByTestId(`chat-view-${id}`);
			await expect(view.getByText("Started it.")).toBeVisible({ timeout: 15_000 });
			await setSubagentRow(student.workspaceId, id);
			const panel = await openBackgroundCard(view);
			await expectFloatingCard(view, panel);
			// A wide pane gives the card its widest margin and caps its width.
			const area = await box(view.locator(".pk-chat-main"));
			const card = await box(panel);
			expect(card.y - area.y).toBeGreaterThanOrEqual(MARGIN_MAX - 1);
			expect(card.width).toBeGreaterThan(CARD_MAX - 1);
			// The composer stays usable below the card.
			const composer = view.getByTestId("chat-composer-input");
			await composer.click();
			await page.keyboard.type("Hello");
			await expect(composer).toContainText("Hello");
			await expectNoViolations(page, `[data-testid="chat-view-${id}"]`);

			// The chat's own row in the project list closes the card; the
			// keyboard stays on the row, where following its link leaves it.
			const row = page.getByTestId(`agent-row-${id}`);
			await row.click();
			await expect(view.getByTestId("subagent-panel")).toHaveCount(0);
			await expect(row).toBeFocused();
			await expect(view.getByTestId("chat-scroll")).not.toHaveAttribute("inert");

			// A subagent row still opens it, and Enter on the chat's row closes it.
			const rows = page.getByRole("list", { name: "Agents in Dashboard" });
			await rows.getByRole("link", { name: /^Count the routes/ }).click();
			await expect(panel.getByRole("heading", { level: 2 })).toBeFocused();
			await row.focus();
			await page.keyboard.press("Enter");
			await expect(view.getByTestId("subagent-panel")).toHaveCount(0);
			await expect(row).toBeFocused();
		});

		for (const { name, width } of [
			{ name: "a split pane", width: 1600 },
			{ name: "a very narrow pane", width: 1100 },
		] as const) {
			test(`in ${name} the card still floats inside the pane's whole focus ring`, async ({
				page,
				context,
			}) => {
				const { id, view, panel } = await openSplit(page, context, width);
				// The card never paints over the focused pane's ring.
				await expectEvenRing(page, page.getByTestId(`terminal-leaf-${id}`));
				await expectFloatingCard(view, panel);
				await expectNoViolations(page, `[data-testid="chat-view-${id}"]`);
				await page.keyboard.press("Escape");
				await expect(view.getByTestId("subagent-panel")).toHaveCount(0);
				await expect(view.getByTestId("chat-scroll")).not.toHaveAttribute("inert");
			});
		}
	});
}
