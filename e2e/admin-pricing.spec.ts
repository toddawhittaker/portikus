import { mkdirSync } from "node:fs";

import { type Browser, expect, type Page, test } from "@playwright/test";
import { AI_NOTICE_VERSION } from "../packages/contracts/dist/ai.js";
import { FAKE_PRICE_ROWS } from "./fake-model-server.mjs";
import {
	createSignedInUser,
	expectNoViolations,
	lockSharedState,
	openAdmin,
	query,
	WEB_ORIGIN,
} from "./helpers";
import { FAKE_MODEL_PORT } from "./ports";

/**
 * The Model prices tab (SPEC.md sections 10.8 and 20.4) against the real API
 * and the fake model server: a check reads the fake pricing pages and
 * proposes rows, each accepted or rejected on its own; rows are added,
 * edited and deleted by hand; a refused source says so. An instructor gets
 * no tab.
 */

/** The same lock as the AI settings specs: these tests change the one AI settings row. */
const AI_SETTINGS_LOCK = "e2e-ai-settings";
const SHOTS = "/tmp/epic69/t12/shots";

const AI_COLUMNS =
	"enabled, provider_kind, base_url, model, key_sealed, key_hint, monthly_token_cap, conversation_token_budget, notice_version, notice_accepted_by, notice_accepted_at, price_sources";
// In the order rows can be put back: proposals name their run.
const PRICE_TABLES = ["model_prices", "price_runs", "price_proposals"] as const;

// The fake answers each provider's page with its one row; "refuse" in an address gets a 403.
const SOURCES = [
	"https://developers.openai.com/api/docs/pricing",
	"https://platform.claude.com/docs/en/about-claude/pricing",
	"https://www.anthropic.com/refuse",
	"https://platform.openai.com/moved",
];

let savedAi: Record<string, unknown> | undefined;
const savedTables: Partial<Record<(typeof PRICE_TABLES)[number], unknown[]>> = {};
let release: (() => Promise<void>) | undefined;

async function clearPrices() {
	for (const table of [...PRICE_TABLES].reverse()) await query(`DELETE FROM ${table}`);
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
	// Other specs hold the lock for minutes; waiting for it is not a failure.
	test.setTimeout(600_000);
	release = await lockSharedState(AI_SETTINGS_LOCK);
	[savedAi] = await query(`select ${AI_COLUMNS} from ai_settings where id = 1`);
	for (const table of PRICE_TABLES)
		savedTables[table] = await query(`select * from ${table}`);
	mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => {
	if (savedAi) {
		const columns = AI_COLUMNS.split(", ");
		await query(
			`update ai_settings set ${columns.map((c, i) => `${c} = $${i + 1}`).join(", ")} where id = 1`,
			columns.map((c) => savedAi?.[c]),
		);
	}
	await clearPrices();
	for (const table of PRICE_TABLES) {
		await query(
			`insert into ${table} select * from json_populate_recordset(null::${table}, $1)`,
			[JSON.stringify(savedTables[table] ?? [])],
		);
	}
	await release?.();
});

test.beforeEach(async ({ page }) => {
	await clearPrices();
	await query(
		`update ai_settings set enabled = false, price_sources = $1 where id = 1`,
		[SOURCES],
	);
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
});

/** A saved provider and key, the notice accepted, and the assistant on, through the API. */
async function turnOn(page: Page): Promise<void> {
	const headers = { origin: WEB_ORIGIN };
	const put = await page.request.put("/admin/ai", {
		headers,
		data: {
			providerKind: "openai-compatible",
			baseUrl: "https://api.openai.com/v1",
			model: "fake-model-1",
			key: "sk-e2e-not-a-secret",
			// The highest cap the API takes, so usage rows other specs seed
			// cannot spend this month's allowance; afterAll restores it.
			monthlyTokenCap: 10_000_000_000,
		},
	});
	expect(put.ok(), await put.text()).toBe(true);
	const notice = await page.request.post("/admin/ai/notice", {
		headers,
		data: { noticeVersion: AI_NOTICE_VERSION },
	});
	expect(notice.ok(), await notice.text()).toBe(true);
	const on = await page.request.put("/admin/ai", { headers, data: { enabled: true } });
	expect(on.ok(), await on.text()).toBe(true);
}

async function openPricing(page: Page) {
	await page.getByRole("link", { name: "Model prices" }).click();
	await expect(page).toHaveURL(/\/admin\/pricing$/);
	await expect(
		page.getByRole("heading", { level: 2, name: "Model prices", exact: true }),
	).toBeVisible({ timeout: 15_000 });
}

test("a check proposes rows from the source pages; one is accepted and one rejected", async ({
	page,
}) => {
	await turnOn(page);
	await openPricing(page);
	await page.getByTestId("pricing-refresh").click();
	await expect(page.getByTestId("pricing-run-status")).toHaveText("Done", {
		timeout: 60_000,
	});

	// The refused source reads as a sentence and points at the Sources offer.
	const failure = page
		.getByTestId("pricing-run-failures")
		.locator('li[data-code="refused"]');
	await expect(failure).toContainText("www.anthropic.com");
	await expect(failure).toContainText("refused the request");
	await expect(failure.getByRole("link", { name: "Go to Sources" })).toBeVisible();

	// A page that moved to a host the proxy does not allow names the new host and address.
	const moved = page
		.getByTestId("pricing-run-failures")
		.locator('li[data-code="moved"]');
	await expect(moved).toContainText("platform.openai.com");
	await expect(moved).toContainText(
		"The page moved to pricing-moved.invalid, which the server proxy does not allow. Change this source to https://pricing-moved.invalid/pricing, or allow pricing-moved.invalid.",
	);
	await expect(moved.getByRole("link", { name: "Go to Sources" })).toBeVisible();

	const openai = page.getByTestId(`proposal-${FAKE_PRICE_ROWS.openai.model}`);
	const anthropic = page.getByTestId(`proposal-${FAKE_PRICE_ROWS.anthropic.model}`);
	await expect(openai).toContainText("a new row");
	await expect(openai).toContainText(FAKE_PRICE_ROWS.openai.sourceQuote);
	// The proposal lists the output price the model read from the page.
	await expect(openai.getByRole("row", { name: /Output per million/ })).toContainText(
		"$8.00",
	);
	await expect(anthropic).toBeVisible();

	await page.screenshot({ path: `${SHOTS}/proposals-dark.png`, fullPage: true });
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "light" });
	await page.screenshot({ path: `${SHOTS}/proposals-light.png`, fullPage: true });
	await expectNoViolations(page, "main");

	await openai.getByTestId("proposal-accept").click();
	await expect(openai).toHaveCount(0);
	// The next proposal takes the keyboard, by its heading.
	await expect(anthropic.getByRole("heading", { level: 4 })).toBeFocused();
	await expect(
		anthropic.getByRole("button", {
			name: `Reject ${FAKE_PRICE_ROWS.anthropic.model}`,
			exact: true,
		}),
	).toBeVisible();
	await expect(
		page.getByTestId(`price-row-${FAKE_PRICE_ROWS.openai.model}`),
	).toContainText("$2.00");
	await expect(
		page.getByTestId(`price-row-${FAKE_PRICE_ROWS.openai.model}`),
	).toContainText("$8.00");
	// With a price row and its Quote disclosure on the page, in both themes.
	const quote = page
		.getByTestId(`price-row-${FAKE_PRICE_ROWS.openai.model}`)
		.getByText("Quote");
	expect((await quote.boundingBox())?.height).toBeGreaterThanOrEqual(24);
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "dark" });
	await anthropic.getByTestId("proposal-reject").click();
	await expect(page.getByTestId("pricing-proposals")).toHaveCount(0);
	// After the last proposal, the Prices group takes the keyboard.
	await expect(
		page.getByRole("heading", { level: 3, name: "Prices", exact: true }),
	).toBeFocused();
	await expect(
		page.getByTestId(`price-row-${FAKE_PRICE_ROWS.anthropic.model}`),
	).toHaveCount(0);

	const decided = await query<{ model: string; status: string }>(
		"select model, status from price_proposals order by model",
	);
	expect(decided).toEqual([
		{ model: FAKE_PRICE_ROWS.anthropic.model, status: "rejected" },
		{ model: FAKE_PRICE_ROWS.openai.model, status: "accepted" },
	]);
	// The student estimate reads the accepted row from the public table.
	const table = await page.request.get("/pricing");
	expect((await table.json()).prices.map((p: { model: string }) => p.model)).toEqual([
		FAKE_PRICE_ROWS.openai.model,
	]);
});

const MODEL_SERVER = `http://127.0.0.1:${FAKE_MODEL_PORT}`;

test("a price page the model reads without an output price proposes nothing", async ({
	page,
}) => {
	// The model answers the openai page twice (the second try follows the refusal) with a row that lacks it.
	const { outputPricePerMillion: _omit, ...unpriced } = FAKE_PRICE_ROWS.openai;
	const scripted = await fetch(`${MODEL_SERVER}/__script`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			match: "fake:prices:openai",
			steps: [
				{ toolCalls: [{ name: "submit_rows", arguments: { rows: [unpriced] } }] },
				{ toolCalls: [{ name: "submit_rows", arguments: { rows: [unpriced] } }] },
			],
		}),
	});
	expect(scripted.ok).toBe(true);
	try {
		await query(`update ai_settings set price_sources = $1 where id = 1`, [
			[SOURCES[0]],
		]);
		await turnOn(page);
		await openPricing(page);
		await page.getByTestId("pricing-refresh").click();
		await expect(page.getByTestId("pricing-run-status")).toHaveText("Failed", {
			timeout: 60_000,
		});
		await expect(page.getByTestId("pricing-run-failures")).toContainText(
			"found no prices",
		);
		await expect(page.getByTestId("pricing-proposals")).toHaveCount(0);
		expect(await query("select 1 from price_proposals")).toHaveLength(0);
	} finally {
		await fetch(`${MODEL_SERVER}/__reset`, { method: "POST" });
	}
});

test("a proposal saved before output prices needs one entered before it can be accepted", async ({
	page,
}) => {
	const [run] = await query<{ id: string }>(
		`insert into price_runs (trigger, status, finished_at) values ('manual', 'done', now()) returning id`,
	);
	const [old] = await query<{ id: string }>(
		`insert into price_proposals
		   (run_id, provider, model, input_price_per_million, output_price_per_million,
		    cache_read_ratio, cache_write_ratio, cache_ttl_seconds, source_url, source_quote)
		 values ($1, 'openai', 'e2e-old-model', 3, null, 0.1, 1.25, 300,
		         'https://developers.openai.com/api/docs/pricing', 'E2E Old Model: input $3 per million')
		 returning id`,
		[run?.id],
	);
	await openPricing(page);
	const proposal = page.getByTestId("proposal-e2e-old-model");
	await expect(proposal).toContainText("a new row");
	await expect(proposal.getByRole("row", { name: /Output per million/ })).toContainText(
		"None",
	);
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "dark" });

	// The field is named for its model, and the source comes first in Tab order.
	await expect(
		proposal.getByLabel("Output price per million tokens for e2e-old-model"),
	).toBeVisible();
	const sourceFirst = await proposal.evaluate((el) => {
		const link = el.querySelector("a[href]");
		const input = el.querySelector("input");
		return (
			!!link &&
			!!input &&
			!!(link.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING)
		);
	});
	expect(sourceFirst).toBe(true);

	// Accepting with no price is refused on the page and by the server.
	await proposal.getByTestId("proposal-accept").click();
	await expect(proposal.getByText(/per million output tokens, above 0/)).toBeVisible();
	await expect(proposal.getByLabel(/^Output price/)).toBeFocused();
	const direct = await page.request.post(
		`/admin/pricing/proposals/${old?.id}/decision`,
		{ headers: { origin: WEB_ORIGIN }, data: { decision: "accept" } },
	);
	expect(direct.status()).toBe(400);
	expect(
		await query("select status from price_proposals where id = $1", [old?.id]),
	).toEqual([{ status: "pending" }]);
	expect(await query("select 1 from model_prices")).toHaveLength(0);

	await proposal.getByLabel(/^Output price/).fill("12.5");
	await proposal.getByTestId("proposal-accept").click();
	await expect(page.getByTestId("pricing-proposals")).toHaveCount(0);
	const row = page.getByTestId("price-row-e2e-old-model");
	await expect(row).toContainText("$3.00");
	await expect(row).toContainText("$12.50");
});

test("rows are added, edited and deleted by hand", async ({ page }) => {
	await openPricing(page);
	// The assistant is off here, so a check cannot start and the page says why.
	await expect(page.getByTestId("pricing-refresh-reason")).not.toBeEmpty();
	await expect(page.getByText("No prices yet")).toBeVisible();

	await page.getByTestId("price-row-add").click();
	const dialog = page.getByTestId("price-row-dialog");
	await dialog.getByTestId("price-row-save").click();
	await expect(dialog.getByText(/Give the model's name/)).toBeVisible();
	await expect(dialog.getByText(/per million output tokens, above 0/)).toBeVisible();
	await dialog.getByLabel("Model", { exact: true }).fill("e2e-model-9");
	await dialog.getByLabel(/^Input price/).fill("4");
	await dialog.getByLabel(/^Output price/).fill("20");
	await dialog.getByLabel(/^Cache read ratio/).fill("0.1");
	await dialog.getByLabel(/^Cache write ratio/).fill("1.25");
	await dialog
		.getByLabel(/^Source page/)
		.fill("https://platform.claude.com/docs/en/about-claude/pricing");
	await dialog
		.getByLabel(/^Quote from the source/)
		.fill("E2E Model 9: $4 per million input");
	await dialog.getByTestId("price-row-save").click();
	const row = page.getByTestId("price-row-e2e-model-9");
	await expect(row).toContainText("$4.00");
	await expect(row).toContainText("$20.00");

	await page.screenshot({ path: `${SHOTS}/table-dark.png`, fullPage: true });
	await page.emulateMedia({ colorScheme: "light" });
	await page.screenshot({ path: `${SHOTS}/table-light.png`, fullPage: true });
	await page.emulateMedia({ colorScheme: "dark" });

	await row.getByRole("button", { name: "Edit e2e-model-9" }).click();
	await dialog.getByLabel(/^Input price/).fill("4.5");
	await dialog.getByLabel(/^Output price/).fill("22.5");
	await dialog.getByTestId("price-row-save").click();
	await expect(row).toContainText("$4.50");
	await expect(row).toContainText("$22.50");

	const trash = row.getByRole("button", { name: "Delete e2e-model-9" });
	await trash.click();
	const confirm = page.getByTestId("price-row-delete-dialog");
	// Cancelling returns to the row's trash button.
	await confirm.getByRole("button", { name: "Cancel" }).click();
	await expect(confirm).toHaveCount(0);
	await expect(trash).toBeFocused();
	await trash.click();
	await confirm.getByRole("button", { name: "Delete row" }).click();
	await expect(row).toHaveCount(0);
	await expect(page.getByText("No prices yet")).toBeVisible();
});

test("a check the monthly cap stopped names the page it stopped before, in both themes", async ({
	page,
}) => {
	await query(
		`insert into price_runs (trigger, status, error_code, finished_at)
		 values ('weekly', 'failed', 'platform.claude.com:monthly-cap', now())`,
	);
	await openPricing(page);
	const failure = page
		.getByTestId("pricing-run-failures")
		.locator('li[data-code="monthly-cap"]');
	await expect(failure).toContainText("platform.claude.com");
	await expect(failure).toContainText(
		"This month's AI token cap is spent, so the check stopped before this page.",
	);
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "light" });
	await expect(failure).toBeVisible();
	await expectNoViolations(page, "main");
});

test("the sources list the saved pages", async ({ page }) => {
	await openPricing(page);
	const list = page.getByTestId("pricing-source-list");
	for (const source of SOURCES) await expect(list).toContainText(source);
	// Remove goes with its row; the next Remove takes the keyboard. Nothing is saved.
	const removes = list.getByRole("button");
	const second = await removes.nth(1).getAttribute("aria-label");
	await removes.first().click();
	await expect(
		list.getByRole("button", { name: second ?? "", exact: true }),
	).toBeFocused();
	// Another port is refused with the rule spelled out.
	const add = page.getByLabel(/^Add a page/);
	await add.fill("https://prices.example.com:8443/llm");
	await page.getByRole("button", { name: "Add", exact: true }).click();
	await expect(
		page.getByText("Use port 443; the server's proxy opens no other port."),
	).toBeVisible();
	await expect(list).not.toContainText("prices.example.com");
	// Each other refusal names what is wrong.
	for (const [address, sentence] of [
		["https://prices.example.com/llm#table", "Leave out everything from the # on"],
		["https://8.8.8.8/llm", "Give a host name, not an IP address."],
		["https://localhost/llm", "That is a private or local host"],
		["http://prices.example.com/llm", "Give the page's https:// address."],
	] as const) {
		await add.fill(address);
		await page.getByRole("button", { name: "Add", exact: true }).click();
		await expect(page.getByText(sentence)).toBeVisible();
	}
	await expect(list).not.toContainText("prices.example.com");
	await page.screenshot({ path: `${SHOTS}/sources-dark.png`, fullPage: true });
	await expectNoViolations(page, "main");
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, "main");
	await page.screenshot({ path: `${SHOTS}/sources-light.png`, fullPage: true });
});

test("a page address with a query string is saved and still listed after a reload", async ({
	page,
}) => {
	// A real host offer writes a root site job; what the page sent is not what this checks.
	await page.route("**/admin/ai", async (route) => {
		const request = route.request();
		if (request.method() !== "PUT") return route.fallback();
		const { addProxyHost: _, ...rest } = request.postDataJSON() as Record<
			string,
			unknown
		>;
		await route.fallback({ postData: JSON.stringify(rest) });
	});
	const expanded =
		"https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true";
	await openPricing(page);
	const list = page.getByTestId("pricing-source-list");
	await page.getByLabel(/^Add a page/).fill(expanded);
	await page.getByRole("button", { name: "Add", exact: true }).click();
	await expect(list).toContainText(expanded);
	await page.getByTestId("pricing-sources-save").click();
	await expect(page.getByText("Sources saved", { exact: true })).toBeVisible();

	await page.reload();
	await expect(page.getByTestId("pricing-source-list")).toContainText(expanded, {
		timeout: 15_000,
	});
	const view = await page.request.get("/admin/ai");
	expect((await view.json()).priceSources).toContain(expanded);
	await expectNoViolations(page, "main");
});

async function instructorPage(browser: Browser): Promise<Page> {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	const { userId } = await createSignedInUser(context, "student");
	await query("update users set role = 'instructor' where id = $1", [userId]);
	return context.newPage();
}

test("an instructor gets no Model prices tab and no admin price routes", async ({
	browser,
}) => {
	const page = await instructorPage(browser);
	await page.goto("/admin/pricing");
	await expect(page).toHaveURL(/\/for-administrators$/, { timeout: 15_000 });
	await expect(page.getByRole("link", { name: "Model prices" })).toHaveCount(0);
	expect((await page.request.get("/admin/pricing")).status()).toBe(403);
	await page.context().close();
});
