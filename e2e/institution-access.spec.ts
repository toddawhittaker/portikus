import { expect, type Page, test } from "@playwright/test";
import { inBothThemes } from "./chat-helpers";
import { createSignedInUser, expectNoViolations, loginAs } from "./helpers";
import { WEB_ORIGIN } from "./ports";

/** The section of one Help topic: the section that holds the topic's heading. */
const topicOf = (page: Page, id: string) =>
	page.locator("section", { has: page.locator(`h3#${id}`) }).last();

/**
 * What Portikus says about institution-paid coding-agent access and
 * about side conversations (SPEC.md sections 10.2, 10.6 and 25.8): the text is static. Access the institution pays for uses a
 * key issued to each student, and a shared key is never placed in a
 * workspace. The
 * side-panel note itself is checked in chat-side.spec.ts.
 */

const INSTITUTION_ACCESS =
	"Institution-paid coding-agent access uses a key issued to each student, uploaded under Coding agent keys on the AI tab. A student without a key signs in with their own account, and a shared key is never placed in a workspace.";

const STUDENT_INSTITUTION_ACCESS =
	"If your administrator has issued you a coding-agent key, Claude Code and Codex in your own workspace use it, so you do not need to sign in to your own account. Without one you sign in with your own account. A shared key is never placed in a workspace.";

const CODEX_SIDE =
	"It can't change your files. Tools that their own server marks read-only can still run there, as they do in the main chat.";

test("the Agent usage tab says how institution-paid access works", async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await loginAs(page, "carol");
	await page.goto("/admin/agents");
	await expect(page.getByTestId("agent-usage-institution-access")).toHaveText(
		INSTITUTION_ACCESS,
	);
	await inBothThemes(page, () => expectNoViolations(page));
});

test("the administrator help says it under Agent usage", async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await loginAs(page, "carol");
	await page.goto("/admin/help#admin-agents");
	await expect(topicOf(page, "admin-agents")).toContainText(INSTITUTION_ACCESS);
	await inBothThemes(page, () => expectNoViolations(page));
});

test("the student help says it in Getting started and promises the side conversation exactly", async ({
	browser,
}) => {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	await createSignedInUser(context, "student");
	const page = await context.newPage();
	await page.emulateMedia({ colorScheme: "dark" });
	await page.goto("/help#student-getting-started");
	await expect(topicOf(page, "student-getting-started")).toContainText(
		STUDENT_INSTITUTION_ACCESS,
	);
	await expect(topicOf(page, "student-claude-chat")).toContainText(
		"without tools, so it can't change your files. Nothing you ask there joins the chat.",
	);
	await expect(topicOf(page, "student-codex-chat")).toContainText(CODEX_SIDE);
	await inBothThemes(page, () => expectNoViolations(page));
	await context.close();
});
