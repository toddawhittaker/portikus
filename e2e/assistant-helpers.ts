import { expect, type Locator, type Page } from "@playwright/test";
import { AI_NOTICE_VERSION } from "../packages/contracts/dist/ai.js";
import { holdSharedState, query, WEB_ORIGIN } from "./helpers";
import { FAKE_MODEL_PORT } from "./ports";

/**
 * What the assistant specs share: scripting the fake model server, turning
 * the assistant on, driving the panel, and holding the site's one AI
 * settings row while a spec changes it.
 */

const MODEL = `http://127.0.0.1:${FAKE_MODEL_PORT}`;

/** Held alone: these specs turn the site's one AI settings row on and off. */
export const AI_SETTINGS_LOCK = "e2e-ai-settings";

const ROW_COLUMNS =
	"enabled, provider_kind, base_url, model, key_sealed, key_hint, monthly_token_cap, conversation_token_budget, notice_version, notice_accepted_by, notice_accepted_at";

/** Script the fake model: when the last message contains `match`, answer with `steps`, one per model turn. */
export async function script(match: string, steps: unknown[]): Promise<void> {
	const response = await fetch(`${MODEL}/__script`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ match, steps }),
	});
	if (!response.ok)
		throw new Error(`the fake model refused the script: ${response.status}`);
}

/**
 * Take the AI settings lock and remember the row; the function it returns
 * puts the row back as the other holder of the lock left it, then releases.
 */
export async function holdAiSettings(): Promise<() => Promise<void>> {
	const release = await holdSharedState(AI_SETTINGS_LOCK);
	const [saved] = await query(`select ${ROW_COLUMNS} from ai_settings where id = 1`);
	return async () => {
		if (saved) {
			const columns = ROW_COLUMNS.split(", ");
			await query(
				`update ai_settings set ${columns.map((c, i) => `${c} = $${i + 1}`).join(", ")} where id = 1`,
				columns.map((c) => saved[c]),
			);
		}
		await release();
	};
}

/**
 * Save a provider and key and accept the notice, then turn the assistant
 * on or off. The API's AI_TEST_BASE_URL sends the model calls to the fake
 * server whatever base address is saved.
 */
export async function setAssistant(page: Page, enabled: boolean): Promise<void> {
	const headers = { origin: WEB_ORIGIN };
	const put = await page.request.put("/admin/ai", {
		headers,
		data: {
			providerKind: "openai-compatible",
			baseUrl: "https://api.openai.com/v1",
			model: "fake-model-1",
			key: "sk-e2e-assistant-WXYZ",
			// The highest cap the API takes, so usage rows other specs seed
			// cannot spend this month's allowance; holdAiSettings restores it.
			monthlyTokenCap: 10_000_000_000,
		},
	});
	expect(put.ok(), await put.text()).toBe(true);
	const notice = await page.request.post("/admin/ai/notice", {
		headers,
		data: { noticeVersion: AI_NOTICE_VERSION },
	});
	expect(notice.ok(), await notice.text()).toBe(true);
	const toggle = await page.request.put("/admin/ai", { headers, data: { enabled } });
	expect(toggle.ok(), await toggle.text()).toBe(true);
}

export function panelOf(page: Page): Locator {
	return page.getByRole("complementary", { name: "Assistant", exact: true });
}

export async function openPanel(page: Page): Promise<Locator> {
	await page.getByRole("button", { name: "Assistant", exact: true }).click();
	const panel = panelOf(page);
	await expect(panel).toBeVisible();
	return panel;
}

export async function ask(panel: Locator, text: string): Promise<void> {
	const box = panel.getByRole("textbox", { name: "Message the assistant" });
	await expect(
		panel.getByTestId("assistant-conv-empty").or(panel.locator(".pk-chat-log")),
	).toBeVisible();
	await box.fill(text);
	await box.press("Enter");
}

/** The reads a Diagnose or setup conversation ran, each a tool block, kept in the folded "Worked for" lines. */
export const toolBlocks = (page: Page): Locator =>
	panelOf(page).locator("details.pk-chat-tool");

/**
 * A Diagnose or setup conversation's reads are stored as the model's first
 * step after the person's message, so the fake model counts them as a step
 * it took: its first scripted step is never asked for.
 */
export function afterReads(steps: unknown[]): unknown[] {
	return [{ text: "The reads, already run." }, ...steps];
}

/** Open a fresh conversation, send `text`, and return the panel and its first approval card. */
export async function askForCard(
	page: Page,
	text: string,
): Promise<{ panel: Locator; card: Locator }> {
	const panel = await openPanel(page);
	await panel.getByRole("button", { name: "New conversation" }).click();
	await ask(panel, text);
	const card = panel.getByTestId("approval-card").first();
	await expect(card).toBeVisible({ timeout: 15_000 });
	return { panel, card };
}

/**
 * Make the one pending card whose inputs contain `needle` older than its 30
 * minutes (SPEC.md section 20.5, "Cards"), as if it had been shown that
 * long ago. The server expires it when it is next answered or swept.
 */
export async function backdateApproval(needle: string): Promise<void> {
	const rows = await query(
		`update assistant_approvals set created_at = now() - interval '31 minutes'
		 where status = 'pending' and input::text like $1 returning id`,
		[`%${needle}%`],
	);
	expect(rows).toHaveLength(1);
}
