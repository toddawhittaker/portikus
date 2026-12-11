import { randomUUID } from "node:crypto";
import { type Browser, expect, test } from "@playwright/test";
import {
	createStudent,
	lockSharedState,
	loginAs,
	openToggletip,
	query,
	settledAxe,
	WCAG_TAGS,
} from "./helpers";
import { expectUsageColumnsAligned } from "./usage-tables";

/**
 * The Agent usage tab (SPEC.md sections 20.1 and 25.10): everyone's totals
 * for a Claude Code row and a Codex row, seeded straight into
 * agent_usage_days. The person has a made-up name so other tests' rows
 * never match.
 */
/** The people whose usage rows a test seeded, removed after it whether it passed or not. */
const seeded: string[] = [];

/**
 * Assistant tokens count against the site's monthly cap and the other
 * specs' pricing and assistant checks, so none may outlive the test.
 */
test.afterEach(async () => {
	const ids = seeded.splice(0);
	if (ids.length === 0) return;
	await query("delete from ai_usage_days where user_id = any($1::uuid[])", [ids]);
	await query("delete from agent_usage_days where user_id = any($1::uuid[])", [ids]);
});

async function seedUsage(browser: Browser) {
	// Its own context, so the student's session cookie stays out of the admin's page.
	const context = await browser.newContext();
	const student = await createStudent(context);
	seeded.push(student.userId);
	await context.close();
	const name = `Usage ${randomUUID().slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	const boot = randomUUID();
	const insert = (agent: string, model: string, cost: number | null, day: string) =>
		query(
			`insert into agent_usage_days
			   (user_id, boot_id, day, agent, model, sessions, input_tokens, output_tokens,
			    cache_read_tokens, cache_write_tokens, cost_usd, lines_added, lines_removed)
			 values ($1, $2, current_date - $6::int, $3, $4, 2, 1200, 3400, 5600, 780, $5, 90, 12)`,
			[student.userId, boot, agent, model, cost, day],
		);
	await insert("claude", "opus", 4.5, "1");
	await insert("codex", "gpt", null, "1");
	// Outside 7 days but inside 30.
	await insert("claude", "opus-old", 1.25, "20");
	await query(
		`insert into ai_usage_days
		   (day, user_id, purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
		 values (current_date, $1, 'assistant', 'e2e-model', 4321, 1234, 600, 400)`,
		[student.userId],
	);
	return name;
}

test("the Agent usage tab lists each person and agent, with a period choice", async ({
	page,
	browser,
}) => {
	const name = await seedUsage(browser);
	await loginAs(page, "carol");
	await page.goto("/admin/agents");

	await expect(page).toHaveTitle(/Agent usage, Administration/);
	await expect(
		page.getByRole("heading", { level: 2, name: "Agent usage", exact: true }),
	).toBeVisible();
	await expect(page.getByTestId("intro-admin-agents")).toContainText(
		"never include prompts or code",
	);

	const people = page.getByTestId("agent-usage-users");
	const claude = people.getByRole("row", { name: new RegExp(`${name} Claude Code`) });
	await expect(claude).toContainText("$4.50");
	await expect(claude).toContainText("1,200");
	const codex = people.getByRole("row", { name: new RegExp(`${name} Codex`) });
	// The dash is hidden from a screen reader, which hears "no cost".
	await expect(codex.getByRole("cell").nth(5)).toHaveText("—no cost");
	await expect(codex.getByRole("cell").nth(5).getByText("—")).toHaveAttribute(
		"aria-hidden",
		"true",
	);
	await expect(page.getByTestId("agent-usage-daily")).toBeVisible();
	await expectUsageColumnsAligned(page);

	// The 20-day-old row appears only once the period grows.
	await page.getByRole("combobox", { name: "Period" }).click();
	await page.getByRole("option", { name: "Last 30 days" }).click();
	await expect(claude).toContainText("$5.75");

	await people.getByRole("button", { name: "About Estimated API cost" }).click();
	await expect(openToggletip(page)).toContainText("not what a subscription pays");
});

/**
 * SPEC.md section 25.8 (WCAG 2.4.7, 2.5.8): when the rows stack, the help on
 * the cost and cache columns stays on screen where a finger or a key reaches
 * it, and opens.
 */
for (const colorScheme of ["dark", "light"] as const) {
	test(`the column help stays reachable when the usage rows stack (${colorScheme})`, async ({
		page,
		browser,
	}) => {
		await seedUsage(browser);
		await page.setViewportSize({ width: 375, height: 800 });
		await page.emulateMedia({ colorScheme });
		await loginAs(page, "carol");
		await page.goto("/admin/agents");

		const people = page.getByTestId("agent-usage-users");
		for (const name of ["Estimated API cost", "Cache tokens"]) {
			const help = people.getByRole("button", { name: `About ${name}` });
			await help.scrollIntoViewIfNeeded();
			const box = await help.boundingBox();
			expect(box, `${name} help has a box`).not.toBeNull();
			expect(box?.width ?? 0, `${name} help width`).toBeGreaterThanOrEqual(24);
			expect(box?.height ?? 0, `${name} help height`).toBeGreaterThanOrEqual(24);
			expect(
				box?.x ?? -1,
				`${name} help starts inside the window`,
			).toBeGreaterThanOrEqual(0);
			expect(
				(box?.x ?? 0) + (box?.width ?? 0),
				`${name} help ends inside the window`,
			).toBeLessThanOrEqual(375);
			// A pointer lands on the button itself: nothing clips or covers it.
			const hit = await help.evaluate((button) => {
				const rect = button.getBoundingClientRect();
				const top = document.elementFromPoint(
					rect.left + rect.width / 2,
					rect.top + rect.height / 2,
				);
				return top !== null && button.contains(top);
			});
			expect(hit, `${name} help is not clipped`).toBe(true);
		}

		// The keyboard reaches it too, and it opens.
		const cost = people.getByRole("button", { name: "About Estimated API cost" });
		await cost.focus();
		await expect(cost).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(openToggletip(page)).toContainText("not what a subscription pays");
		await page.screenshot({
			path: `screenshots/agent-usage-help-375-${colorScheme}.png`,
		});
	});
}

test("the Built-in assistant section shows the month against the cap and each person's use", async ({
	page,
	browser,
}) => {
	const context = await browser.newContext();
	const student = await createStudent(context);
	seeded.push(student.userId);
	await context.close();
	const name = `Assistant ${randomUUID().slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	const model = `e2e-model-${randomUUID().slice(0, 8)}`;
	await query(
		`insert into ai_usage_days
		   (day, user_id, purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
		 values (current_date, $1, 'assistant', $2, 4321, 1234, 600, 400)`,
		[student.userId, model],
	);

	await loginAs(page, "carol");
	await page.goto("/admin/agents");
	const section = page.getByTestId("ai-usage");
	await expect(
		section.getByRole("heading", { name: "Built-in assistant" }),
	).toBeVisible();
	await expect(section.getByRole("meter", { name: "Used this month" })).toBeVisible();
	const row = section.getByRole("row", { name: new RegExp(`${name} Assistant`) });
	await expect(row).toContainText(model);
	await expect(row).toContainText("4,321");
	await expect(row).toContainText("1,234");
	await expect(row).toContainText("1,000");
	await expect(section).not.toContainText("Estimated input cost");
	// No price row names this model, so its estimate is a dash.
	await expect(row.getByRole("cell").last()).toHaveText("—no estimate");
});

/**
 * A reflowed assistant row at a phone width (SPEC.md section 25.8, WCAG 1.4.10):
 * what each cell draws, its box and its text, stays out of every other
 * cell's, and a long model ID wraps inside its own cell instead of running on.
 */
for (const width of [320, 375, 560]) {
	for (const colorScheme of ["dark", "light"] as const) {
		test(`a long model ID wraps inside its cell at ${width} px (${colorScheme})`, async ({
			page,
			browser,
		}) => {
			const context = await browser.newContext();
			const student = await createStudent(context);
			seeded.push(student.userId);
			await context.close();
			const name = `Reflow ${randomUUID().slice(0, 8)}`;
			await query("update users set display_name = $2 where id = $1", [
				student.userId,
				name,
			]);
			const model = `claude-sonnet-5-5-${randomUUID().slice(0, 8)}-20261001`;
			await query(
				`insert into ai_usage_days
				   (day, user_id, purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
				 values (current_date, $1, 'assistant', $2, 4321000, 1234567, 600, 400)`,
				[student.userId, model],
			);
			await page.setViewportSize({ width, height: 800 });
			await page.emulateMedia({ colorScheme });
			await loginAs(page, "carol");
			await page.goto("/admin/agents");
			const row = page
				.getByTestId("ai-usage-users")
				.getByRole("row", { name: new RegExp(`${name} Assistant`) });
			await expect(row).toContainText(model);
			await row.scrollIntoViewIfNeeded();
			await row.screenshot({
				path: `screenshots/agent-usage-reflow-${width}-${colorScheme}.png`,
			});

			const drawn = await row.locator("th, td").evaluateAll((cells) =>
				cells.map((cell) => {
					const box = cell.getBoundingClientRect();
					const range = document.createRange();
					range.selectNodeContents(cell);
					const rects = [...range.getClientRects(), box].filter(
						(rect) => rect.width > 0 && rect.height > 0,
					);
					return {
						text: (cell.textContent ?? "").slice(0, 40),
						left: Math.min(...rects.map((rect) => rect.left)),
						right: Math.max(...rects.map((rect) => rect.right)),
						top: Math.min(...rects.map((rect) => rect.top)),
						bottom: Math.max(...rects.map((rect) => rect.bottom)),
					};
				}),
			);
			expect(drawn.length).toBeGreaterThan(5);
			for (const [i, a] of drawn.entries()) {
				for (const b of drawn.slice(i + 1)) {
					const apart =
						a.right <= b.left + 1 ||
						b.right <= a.left + 1 ||
						a.bottom <= b.top + 1 ||
						b.bottom <= a.top + 1;
					expect(apart, `"${a.text}" and "${b.text}" overlap`).toBe(true);
				}
				expect(a.right, `"${a.text}" runs past the window`).toBeLessThanOrEqual(width);
				expect(a.left, `"${a.text}" starts before the window`).toBeGreaterThanOrEqual(
					0,
				);
			}
		});
	}
}

/** The price table is the AI settings specs' shared state, so this one waits its turn. */
const AI_SETTINGS_LOCK = "e2e-ai-settings";

test("the Built-in assistant section estimates dollars from the price table and says what it left out", async ({
	page,
	browser,
}) => {
	// The wait for another spec holding the settings row counts against this test.
	test.setTimeout(600_000);
	const release = await lockSharedState(AI_SETTINGS_LOCK);
	const priced = `e2e-priced-${randomUUID().slice(0, 8)}`;
	const unpriced = `e2e-unpriced-${randomUUID().slice(0, 8)}`;
	let studentId: string | undefined;
	try {
		const context = await browser.newContext();
		const student = await createStudent(context);
		studentId = student.userId;
		await context.close();
		const name = `Estimate ${randomUUID().slice(0, 8)}`;
		await query("update users set display_name = $2 where id = $1", [
			student.userId,
			name,
		]);
		await query(
			`insert into model_prices
			   (provider, model, input_price_per_million, output_price_per_million,
			    cache_read_ratio, cache_write_ratio, cache_ttl_seconds, source_url, source_quote)
			 values ('openai', $1, 2, 10, 0.1, 1.25, 300, 'https://openai.com/api/pricing', 'e2e')`,
			[priced],
		);
		await query(
			`insert into ai_usage_days
			   (day, user_id, purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
			 values (current_date, $1, 'assistant', $2, 1000000, 100000, 400000, 100000),
			        (current_date, $1, 'assistant', $3, 5000, 500, 0, 0)`,
			[student.userId, priced, unpriced],
		);
		await page.emulateMedia({ colorScheme: "dark" });
		await loginAs(page, "carol");
		await page.goto("/admin/agents");
		const section = page.getByTestId("ai-usage");
		const row = section.getByRole("row", {
			name: new RegExp(`${name} Assistant ${priced}`),
		});
		// 500k new input at $2, 400k cache reads at $0.20, 100k cache writes at $2.50, 100k output at $10.
		await expect(row.getByRole("cell").last()).toHaveText("$2.33");
		const other = section.getByRole("row", {
			name: new RegExp(`${name} Assistant ${unpriced}`),
		});
		await expect(other.getByRole("cell").last()).toHaveText("—no estimate");
		await expect(section.getByTestId("ai-usage-estimate")).toContainText(
			"Rows with no estimate (shown as a dash) are not included",
		);
		await section.getByRole("button", { name: "About Estimate" }).click();
		await expect(openToggletip(page)).toContainText("A rough figure, not an invoice");
		const scan = async () => {
			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		};
		// Price rows are present, so the priced and unpriced cells are both scanned.
		await scan();
		await page.emulateMedia({ colorScheme: "light" });
		await scan();
	} finally {
		await query("delete from model_prices where model = $1", [priced]);
		// Over a million assistant tokens would count against the site's monthly cap.
		await query("delete from ai_usage_days where user_id = $1", [studentId]);
		await release();
	}
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`the Agent usage tab has no automatic accessibility violations (${colorScheme})`, async ({
		page,
		browser,
	}) => {
		await seedUsage(browser);
		await page.emulateMedia({ colorScheme });
		await loginAs(page, "carol");
		await page.goto("/admin/agents");
		await expect(page.getByTestId("agent-usage-users")).toBeVisible();
		await expect(page.getByTestId("ai-usage-users")).toBeVisible();
		const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
	});
}
