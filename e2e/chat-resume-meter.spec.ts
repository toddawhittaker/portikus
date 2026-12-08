import { expect, type Page, test } from "@playwright/test";
import { inBothThemes, makeChatTab, scriptedChat } from "./chat-helpers";
import {
	endTerminal,
	expectNoViolations,
	terminalIds,
	waitForSavedLeaf,
} from "./helpers";

/**
 * A resumed chat's context meter (SPEC.md §10.8, §25.8). The host sends the
 * figures it saved before the workspace stopped on attach, before any new
 * message, so the meter shows the chat's real size and, once the saved cache
 * has passed its cold time, says plainly what that costs.
 */

const SAVED = {
	usedTokens: 84_000,
	windowTokens: 1_000_000,
	model: "claude-opus-5-5",
};

/** Answer every chat socket as a resumed host does: snapshot, settings, then the saved figures. */
async function hostWithSavedFigures(page: Page) {
	await page.routeWebSocket(/\/chat$/, (ws) => {
		const id =
			/\/terminals\/([^/]+)\/chat$/.exec(new URL(ws.url()).pathname)?.[1] ?? "";
		const send = scriptedChat(ws, id);
		send("snapshot", { cards: [], turnRunning: false, truncated: false });
		send("settings", {
			agent: "claude",
			model: "default",
			effort: "high",
			mode: "default",
		});
		const now = Date.now();
		// An hour-long cache written two hours ago: cold before the student says anything.
		send("context", {
			...SAVED,
			cache: { at: now - 7_200_000, ttlSeconds: 3600 },
			now,
		});
	});
}

test("a resumed chat shows its saved count and says the cache has gone cold, before any message", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	const { student, project, id } = await makeChatTab(page, context);
	await waitForSavedLeaf(project.id, id);
	await endTerminal(id);
	await hostWithSavedFigures(page);
	await page.reload();
	await page
		.getByTestId(`terminal-ended-${id}`)
		.getByRole("button", { name: "Resume chat" })
		.click();
	await expect
		.poll(async () => terminalIds(student.workspaceId, project.id))
		.not.toContain(id);
	const [next] = await terminalIds(student.workspaceId, project.id);
	const view = page.getByTestId(`chat-view-${next}`);
	await expect(view).toBeVisible({ timeout: 15_000 });

	const meter = view.getByTestId("composer-context");
	const cache = view.getByTestId("composer-cache");
	await expect(meter).toContainText("Context 84.0k / 1M");
	await expect(meter.getByRole("meter", { name: "Context" })).toHaveAttribute(
		"aria-valuetext",
		"about 84 thousand of 1 million tokens",
	);
	await expect(cache).toHaveAttribute("data-state", "cold");
	await expect(cache).toContainText(
		"Cache cold: your next message re-reads the whole chat once",
	);
	// A screen reader gets the plain sentence, not the visible shorthand.
	expect(await cache.ariaSnapshot()).toContain(
		"The cache has gone cold: your next message re-reads the whole chat once.",
	);
	await expect(cache.locator(".pk-ctx-sight")).toHaveAttribute("aria-hidden", "true");
	// Opening already cold is not news, so nothing is announced.
	await expect(view.getByTestId("chat-composer-status")).toHaveText("");
	// No message has been sent: the count is the saved one, not a new request's.
	await expect(view.getByTestId("chat-turn")).toHaveCount(0);

	await inBothThemes(page, async () => {
		await expect(cache).toBeVisible();
		await expect(meter).toBeVisible();
		await expectNoViolations(page);
	});
});

test("at 320 px wide the cold sentence wraps inside the chat pane, in both themes", async ({
	page,
	context,
}) => {
	test.setTimeout(90_000);
	await page.setViewportSize({ width: 320, height: 800 });
	const { id } = await makeChatTab(page, context);
	await hostWithSavedFigures(page);
	await page.reload();
	const view = page.getByTestId(`chat-view-${id}`);
	await expect(view).toBeVisible({ timeout: 15_000 });
	const cache = view.getByTestId("composer-cache");
	await expect(cache).toHaveAttribute("data-state", "cold");
	await expect(cache).toContainText(
		"Cache cold: your next message re-reads the whole chat once",
	);

	await inBothThemes(page, async () => {
		const fits = await cache.locator(".pk-ctx-sight").evaluate((sight) => {
			const pane = sight.closest('[data-testid^="chat-view-"]');
			const text = sight.getBoundingClientRect();
			const box = (pane ?? document.body).getBoundingClientRect();
			return {
				inPane: text.left >= box.left - 1 && text.right <= box.right + 1,
				inWindow: text.right <= window.innerWidth + 1,
				noPageScroll:
					document.documentElement.scrollWidth <= window.innerWidth,
				wrapped: text.height > 24,
			};
		});
		expect(fits).toEqual({
			inPane: true,
			inWindow: true,
			noPageScroll: true,
			wrapped: true,
		});
		await expectNoViolations(page);
	});
});
