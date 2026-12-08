import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	askForCard,
	holdAiSettings,
	openPanel,
	script,
	setAssistant,
} from "./assistant-helpers";
import {
	addAuthenticatorApp,
	createLocalPasswordAdmin,
	DEX_ACCOUNT_ISSUER,
	expectNoViolations,
	gotoAdmin,
	lapseStepUp,
	loginAs,
	openAdmin,
	query,
	stepUpDialog,
	studentIn,
	WEB_ORIGIN,
} from "./helpers";

/**
 * An approval card's "not approved" and "another sign-in" lines are each said
 * by one live region only (SPEC.md section 25.8): the panel's polite
 * announcer. The card shows the same words as plain visible text, because a
 * remounted card that arrived with a filled alert would be read twice.
 */

const SOON = { timeout: 15_000 };
const OTHER_SIGN_IN_TEXT = "This card was shown in another sign-in. Ask again here.";
const NOT_APPROVED_TEXT =
	"Not approved. Approve again when you are ready to confirm it's you.";

let restore: (() => Promise<void>) | undefined;

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
	// The wait for another spec holding the settings row counts against this hook.
	test.setTimeout(600_000);
	restore = await holdAiSettings();
});
test.afterAll(async () => {
	await restore?.();
});

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	await setAssistant(page, true);
});

/** How many live regions (an alert, a status, or any aria-live that is not off) hold `text`. */
async function liveRegionsSaying(page: Page, text: string): Promise<number> {
	return page.evaluate((words) => {
		const live = (node: Element): boolean => {
			const mode = node.getAttribute("aria-live");
			if (mode !== null) return mode !== "off";
			const role = node.getAttribute("role");
			return role === "alert" || role === "status";
		};
		return [...document.querySelectorAll("[role], [aria-live]")].filter(
			(node) => live(node) && (node.textContent ?? "").includes(words),
		).length;
	}, text);
}

/** The text is shown on the card, and said by exactly one live region. */
async function expectSaidOnce(page: Page, card: Locator, text: string): Promise<void> {
	await expect(card.getByText(text, { exact: true })).toBeVisible(SOON);
	await expect(page.getByTestId("assistant-announcer")).toHaveText(text, SOON);
	expect(await liveRegionsSaying(page, text)).toBe(1);
}

/** The text is shown on the card and said by exactly one live region, the card's own alert. */
async function expectSaidByTheCard(
	page: Page,
	card: Locator,
	text: string,
): Promise<void> {
	await expect(card.getByRole("alert")).toHaveText(text, SOON);
	await expect(page.getByTestId("assistant-announcer")).not.toContainText(text);
	expect(await liveRegionsSaying(page, text)).toBe(1);
}

test("an approval from another sign-in is shown on the card and said by one live region", async ({
	page,
	browser,
}) => {
	const tag = randomUUID().slice(0, 8);
	const student = await studentIn(browser, "Once");
	await script(`e2e-once-${tag}`, [
		{
			toolCalls: [
				{ name: "workspaces_stop", arguments: { path: { id: student.workspaceId } } },
			],
		},
	]);
	await askForCard(page, `e2e-once-${tag}`);

	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const other = await context.newPage();
		await other.emulateMedia({ colorScheme: "dark" });
		await loginAs(other, "carol");
		await other.goto("/admin");
		const panel = await openPanel(other);
		await panel
			.getByRole("button", { name: new RegExp(tag) })
			.first()
			.click();
		const seen = panel.getByTestId("approval-card");
		await expect(seen).toBeVisible(SOON);
		await seen.getByRole("button", { name: "Approve" }).click();

		await expectSaidOnce(other, seen, OTHER_SIGN_IN_TEXT);
		await expect(seen.getByRole("button", { name: "Approve" })).toBeEnabled();
		await expectNoViolations(other, "#pk-assistant-panel");
	} finally {
		await context.close();
	}
});

/**
 * The person cancels the step-up proof. Either the card sees the closed window
 * itself and says so in its own alert, or (the window looked open to it) the
 * server refuses the answer and the panel's announcer says it.
 */
for (const via of ["card", "server"] as const) {
	test(`a cancelled step-up proof is said by one live region (${via === "card" ? "the card's own check" : "the server's refusal"})`, async ({
		browser,
	}) => {
		test.setTimeout(120_000);
		const tag = randomUUID().slice(0, 8);
		const [target] = await query<{ id: string }>(
			`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
			 values ($1, $2, $3, $4, 'student') returning id`,
			[DEX_ACCOUNT_ISSUER, `e2e-${tag}`, `${tag}@e2e-assistant.test`, `Card ${tag}`],
		);
		if (!target) throw new Error("could not create the target");
		await script(`e2e-cancel-${tag}`, [
			{
				toolCalls: [
					{
						name: "run_operation",
						arguments: {
							operation: "users.grant_instructor",
							input: { path: { id: target.id } },
						},
					},
				],
			},
		]);
		const context = await browser.newContext({ baseURL: WEB_ORIGIN });
		try {
			const page = await context.newPage();
			await page.emulateMedia({ colorScheme: "dark" });
			const userId = await createLocalPasswordAdmin(context, {
				prefix: "assistant-live",
				displayName: "Assistant Live",
				mustChange: false,
			});
			await gotoAdmin(page);
			await addAuthenticatorApp(page);
			await setAssistant(page, true);
			const { card } = await askForCard(page, `e2e-cancel-${tag}`);
			const typeBox = card.getByTestId("approval-confirm");
			if ((await typeBox.count()) > 0) await typeBox.fill("users.grant_instructor");
			await lapseStepUp(userId);
			if (via === "server") {
				// The card is told the window is still open, so it sends the answer and the server refuses it.
				await page.route(
					"**/me/step-up",
					(route) =>
						route.fulfill({
							json: {
								needed: false,
								windowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
								passkey: false,
							},
						}),
					{ times: 1 },
				);
			}
			await card.getByRole("button", { name: "Approve" }).click();
			const dialog = stepUpDialog(page);
			await expect(dialog).toContainText("before making this change", SOON);
			await page.keyboard.press("Escape");
			await expect(dialog).toBeHidden();

			if (via === "server") await expectSaidOnce(page, card, NOT_APPROVED_TEXT);
			else await expectSaidByTheCard(page, card, NOT_APPROVED_TEXT);
			await expect(card.getByTestId("approval-outcome")).toHaveCount(0);
			// The remounted card asks for the typed text again before its buttons work.
			if ((await typeBox.count()) > 0) await typeBox.fill("users.grant_instructor");
			await expect(card.getByRole("button", { name: "Approve" })).toBeEnabled();
			await expectNoViolations(page, "#pk-assistant-panel");
		} finally {
			await context.close();
			await query("delete from users where id = $1", [target.id]);
		}
	});
}
