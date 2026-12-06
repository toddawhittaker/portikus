import { expect, type Page, test } from "@playwright/test";
import { createSignedInUser, expectNoViolations, loginAs } from "./helpers";
import { WEB_ORIGIN } from "./ports";

/** The section of one Help topic: the section that holds the topic's heading. */
const topicOf = (page: Page, id: string) =>
	page.locator("section", { has: page.locator(`h3#${id}`) }).last();

/**
 * What Portikus says about institution-provided coding-agent access and
 * about side conversations (SPEC.md sections 10.2, 10.6 and 25.8): the text is static. No per-student key is issued yet, so the
 * access is off, and a shared key is never placed in a workspace. The
 * side-panel note itself is checked in chat-side.spec.ts.
 */

const INSTITUTION_OFF =
	"Institution-provided coding-agent access is off: Portikus does not yet issue a key to each student, and a shared key is never placed in a workspace. Students sign in with their own accounts.";

const CODEX_SIDE =
	"It can't change your files. Tools that their own server marks read-only can still run there, as they do in the main chat.";

for (const colorScheme of ["dark", "light"] as const) {
	test.describe(`in the ${colorScheme} theme`, () => {
		test("the Agent usage tab says institution-provided access is off", async ({
			page,
		}) => {
			await page.emulateMedia({ colorScheme });
			await loginAs(page, "carol");
			await page.goto("/admin/agents");
			await expect(page.getByTestId("agent-usage-institution-access")).toHaveText(
				INSTITUTION_OFF,
			);
			await expectNoViolations(page);
		});

		test("the administrator help says it under Agent usage", async ({ page }) => {
			await page.emulateMedia({ colorScheme });
			await loginAs(page, "carol");
			await page.goto("/admin/help#admin-agents");
			await expect(topicOf(page, "admin-agents")).toContainText(INSTITUTION_OFF);
			await expectNoViolations(page);
		});

		test("the student help says it in Getting started and promises the side conversation exactly", async ({
			browser,
		}) => {
			const context = await browser.newContext({ baseURL: WEB_ORIGIN });
			await createSignedInUser(context, "student");
			const page = await context.newPage();
			await page.emulateMedia({ colorScheme });
			await page.goto("/help#student-getting-started");
			await expect(topicOf(page, "student-getting-started")).toContainText(
				INSTITUTION_OFF,
			);
			await expect(topicOf(page, "student-claude-chat")).toContainText(
				"without tools, so it can't change your files. Nothing you ask there joins the chat.",
			);
			await expect(topicOf(page, "student-codex-chat")).toContainText(CODEX_SIDE);
			await expectNoViolations(page);
			await context.close();
		});
	});
}
