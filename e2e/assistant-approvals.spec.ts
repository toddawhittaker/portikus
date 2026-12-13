import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
	askForCard,
	backdateApproval,
	holdAiSettings,
	openPanel,
	script,
	setAssistant,
} from "./assistant-helpers";
import {
	expectNoViolations,
	loginAs,
	openAdmin,
	query,
	studentIn,
	WEB_ORIGIN,
} from "./helpers";

/**
 * What an approval card says about its own risk and its own age
 * (SPEC.md sections 20.5, "Cards", and 25.8), against the real API and the
 * fake model server: the note after the conversation read student text, the
 * "ask again" text once the 30 minutes have passed, and the line for an
 * approval from a sign-in that did not see the card. Each state is checked
 * with axe in the dark theme first, then the light one.
 */

const SOON = { timeout: 15_000 };
const EXPIRED_TEXT = "This approval expired. Ask again if you still want it.";
const NOTE_TEXT =
	"Proposed after reading text that students wrote or their code produced. Check the inputs before you approve.";
const OTHER_SIGN_IN_TEXT = "This card was shown in another sign-in. Ask again here.";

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

/** No axe violations in the panel, in the dark theme and then the light one. */
async function expectCleanInBothThemes(page: Page): Promise<void> {
	for (const colorScheme of ["dark", "light"] as const) {
		await page.emulateMedia({ colorScheme });
		await expectNoViolations(page, "#pk-assistant-panel");
	}
	await page.emulateMedia({ colorScheme: "dark" });
}

async function desiredState(workspaceId: string): Promise<string | undefined> {
	const [row] = await query<{ desired_state: string }>(
		"select desired_state from workspaces where id = $1",
		[workspaceId],
	);
	return row?.desired_state;
}

test("an approval pressed after its 30 minutes says it expired, shows no buttons, and runs nothing", async ({
	page,
	browser,
}) => {
	const tag = randomUUID().slice(0, 8);
	const student = await studentIn(browser, "Expire me");
	const before = await desiredState(student.workspaceId);
	await script(`e2e-expire-${tag}`, [
		{
			toolCalls: [
				{ name: "workspaces_stop", arguments: { path: { id: student.workspaceId } } },
			],
		},
		{ text: `Stopped ${tag}.` },
	]);
	const { panel, card } = await askForCard(page, `e2e-expire-${tag}`);
	// No student text was read, so no note.
	await expect(card.getByTestId("approval-note")).toHaveCount(0);
	await expect(card.getByTestId("approval-expired")).toHaveCount(0);
	await expectCleanInBothThemes(page);

	await backdateApproval(student.workspaceId);
	const approve = card.getByRole("button", { name: "Approve" });
	// The browser's own clock has not reached the card's time, so the button
	// is still there; if the server's minute sweep got there first, the text is.
	await approve.click({ timeout: 5_000 }).catch(() => undefined);

	const expired = card.getByTestId("approval-expired");
	await expect(expired).toHaveText(EXPIRED_TEXT, SOON);
	await expect(expired).toHaveAttribute("role", "status");
	await expect(expired).toHaveAttribute("aria-live", "polite");
	await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
	await expect(card.getByRole("button", { name: "Deny" })).toHaveCount(0);
	await expect(card.getByTestId("approval-outcome")).toHaveCount(0);
	await expect(card).toContainText("workspaces_stop");
	await expectCleanInBothThemes(page);

	// Nothing ran, and the model's turn did not carry on to a reply.
	expect(await desiredState(student.workspaceId)).toBe(before);
	await expect(panel.getByText(`Stopped ${tag}.`)).toHaveCount(0);
	const [row] = await query<{ status: string }>(
		"select status from assistant_approvals where input::text like $1",
		[`%${student.workspaceId}%`],
	);
	expect(row?.status).toBe("expired");
});

test("the browser's own clock hides the buttons at the card's time, hands focus to the message box and says it once, even after the server closes the card", async ({
	page,
	browser,
}) => {
	// The server's minute sweep closes the card, which can take a minute.
	test.setTimeout(150_000);
	const tag = randomUUID().slice(0, 8);
	const student = await studentIn(browser, "Lapse me");
	const before = await desiredState(student.workspaceId);
	await script(`e2e-lapse-${tag}`, [
		{
			toolCalls: [
				{ name: "workspaces_stop", arguments: { path: { id: student.workspaceId } } },
			],
		},
	]);
	let closedByServer = 0;
	page.on("websocket", (socket) =>
		socket.on("framereceived", (frame) => {
			const text = String(frame.payload);
			if (text.includes('"card.resolved"') && !text.includes('"decision"')) {
				closedByServer += 1;
			}
		}),
	);
	await page.clock.install();
	const { panel, card } = await askForCard(page, `e2e-lapse-${tag}`);
	const approve = card.getByRole("button", { name: "Approve" });
	await approve.focus();
	await expect(approve).toBeFocused();
	await expect(card.getByTestId("approval-expired")).toHaveCount(0);

	// The page's clock passes the card's time; the server has not closed it.
	await page.clock.fastForward(31 * 60_000);
	const expired = card.getByTestId("approval-expired");
	await expect(expired).toHaveText(EXPIRED_TEXT, SOON);
	await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
	await expect(card.getByRole("button", { name: "Deny" })).toHaveCount(0);
	// Focus went to the message box, not to the page body (SPEC.md section 25.8).
	await expect(
		panel.getByRole("textbox", { name: "Message the assistant" }),
	).toBeFocused();
	await expectCleanInBothThemes(page);

	// The server then closes the card: the same element, so the text is not said again.
	const element = await expired.elementHandle();
	await element?.evaluate((node, value) => node.setAttribute("data-probe", value), tag);
	await backdateApproval(student.workspaceId);
	await expect.poll(() => closedByServer, { timeout: 100_000 }).toBe(1);
	// Real time on purpose: the card must stay as it is, so there is no event to
	// wait for; a re-render triggered by the close lands within this.
	await page.waitForTimeout(500);
	await expect(card.getByTestId("approval-expired")).toHaveCount(1);
	await expect(expired).toHaveAttribute("data-probe", tag);
	await expect(expired).toHaveText(EXPIRED_TEXT);
	await expect(
		panel.getByRole("textbox", { name: "Message the assistant" }),
	).toBeFocused();
	expect(await desiredState(student.workspaceId)).toBe(before);
});

test("a change proposed after a read of student text carries the note", async ({
	page,
	browser,
}) => {
	const tag = randomUUID().slice(0, 8);
	const student = await studentIn(browser, "Note me");
	await script(`e2e-note-${tag}`, [
		{ toolCalls: [{ name: "workspaces_list", arguments: {} }] },
		{
			toolCalls: [
				{ name: "workspaces_stop", arguments: { path: { id: student.workspaceId } } },
			],
		},
	]);
	const { card } = await askForCard(page, `e2e-note-${tag}`);
	const note = card.getByTestId("approval-note");
	await expect(note).toHaveText(NOTE_TEXT);
	await expect(card.getByRole("button", { name: "Approve" })).toBeVisible();
	await expect(
		card.getByRole("button", { name: "Approve" }),
	).toHaveAccessibleDescription(NOTE_TEXT);
	await expectCleanInBothThemes(page);
});

test("an approval from another sign-in is told so, and the card stays", async ({
	page,
	browser,
}) => {
	const tag = randomUUID().slice(0, 8);
	const student = await studentIn(browser, "Elsewhere");
	const before = await desiredState(student.workspaceId);
	await script(`e2e-elsewhere-${tag}`, [
		{
			toolCalls: [
				{ name: "workspaces_stop", arguments: { path: { id: student.workspaceId } } },
			],
		},
	]);
	const { card } = await askForCard(page, `e2e-elsewhere-${tag}`);
	const title = (await card.getByRole("heading", { level: 3 }).textContent()) ?? "";
	expect(title).not.toBe("");

	// The same person signs in again somewhere else and sees the same card.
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

		await expect(seen.getByTestId("approval-notice")).toHaveText(
			OTHER_SIGN_IN_TEXT,
			SOON,
		);
		await expect(other.getByTestId("assistant-announcer")).toHaveText(
			OTHER_SIGN_IN_TEXT,
		);
		// The card stays, with working buttons, in both sign-ins.
		await expect(seen.getByRole("button", { name: "Approve" })).toBeEnabled();
		await expect(seen.getByRole("button", { name: "Deny" })).toBeEnabled();
		await expect(seen.getByTestId("approval-outcome")).toHaveCount(0);
		await expect(card.getByRole("button", { name: "Approve" })).toBeEnabled();
		await expectCleanInBothThemes(other);
		expect(await desiredState(student.workspaceId)).toBe(before);
	} finally {
		await context.close();
	}
});
