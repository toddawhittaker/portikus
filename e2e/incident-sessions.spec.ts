import { expect, type Page, test } from "@playwright/test";
import {
	createStudent,
	expectNoViolations,
	expectReflowAt320,
	proveStepUp,
	stepUpDialog,
} from "./helpers";
import { codeField, localAdmin, shot, standInForIncident } from "./incident-helpers";

/**
 * End every session on the Users tab (SPEC.md sections 5.3 and 20.1): a
 * confirmed button that says the caller's own session stays, asks for a
 * second-factor proof every time, and reports what it ended. It signs out
 * every other account, so these tests never run the real one: the browser is
 * given the API's answers instead (e2e/incident-helpers.ts), and the proof is
 * always the real one. The API's side is tested in apps/api.
 */

// Each proof takes a fresh one-time code, which may wait for the next 30-second step.
test.describe.configure({ timeout: 120_000 });

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
});

const endButton = (page: Page) => page.getByTestId("end-all-sessions");
const endDialog = (page: Page) =>
	page.getByRole("alertdialog", { name: "End every session?" });

test("is confirmed, proved every time and reported, by keyboard", async ({ page }) => {
	const { app } = await localAdmin(page, "incident-sessions");
	const stand = await standInForIncident(page);
	await page.goto("/admin/users");
	await expect(endButton(page)).toBeVisible({ timeout: 15_000 });
	await shot(page, "end-sessions-button-dark");
	await expectNoViolations(page);

	// The button is reached by keyboard and opens the confirmation on Cancel.
	await endButton(page).focus();
	await page.keyboard.press("Enter");
	const dialog = endDialog(page);
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await expect(dialog).toContainText("Your own session stays");
	await expect(dialog).toContainText("single sign-on provider");
	await expect(dialog.getByText("Will be removed")).toBeVisible();
	await expect(dialog.getByText("Will be kept")).toBeVisible();
	await expect(
		dialog.getByText("API keys: revoke those on the API keys tab"),
	).toBeVisible();
	await shot(dialog, "end-sessions-confirm-dark");
	await expectNoViolations(page, '[role="alertdialog"]');
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, '[role="alertdialog"]');
	await page.emulateMedia({ colorScheme: "dark" });

	// Escape ends nothing and gives focus back to the button.
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(endButton(page)).toBeFocused();
	expect(stand.refusals).toBe(0);

	// Confirm: the proof is asked for this action; cancelling it ends nothing.
	await page.keyboard.press("Enter");
	await page.keyboard.press("Tab");
	await expect(dialog.getByTestId("dialog-confirm")).toBeFocused();
	await page.keyboard.press("Enter");
	const proof = stepUpDialog(page);
	await expect(proof).toBeVisible();
	await expect(proof).toContainText("before ending every session");
	await shot(proof, "end-sessions-step-up-dark");
	await page.keyboard.press("Escape");
	await expect(proof).toBeHidden();
	await expect(dialog).toBeVisible();
	expect(stand.ended).toBe(0);

	// A wrong code is read on its field; the right one ends the sessions and reports the counts.
	await dialog.getByTestId("dialog-confirm").click();
	await codeField(page).fill("000000");
	await codeField(page).press("Enter");
	await expect(codeField(page)).toHaveAccessibleDescription(/That code is not right/);
	expect(stand.ended).toBe(0);
	await proveStepUp(page, app);
	const toast = page
		.getByRole("region", { name: /^Notifications/ })
		.getByRole("status")
		.filter({ hasText: "Every other session has ended" });
	await expect(toast).toContainText(
		"Ended 12 sessions and 3 preview sessions. Your own session stays.",
	);
	await expect(dialog).toBeHidden();
	await expect(endButton(page)).toBeFocused();
	expect(stand.ended).toBe(1);
	await shot(page, "end-sessions-done-dark");
	await expectNoViolations(page);
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page);
	await page.emulateMedia({ colorScheme: "dark" });
	// The counts wait to be read: the toast stays until it is dismissed.
	await page.waitForTimeout(1500);
	await expect(toast).toBeVisible();
	await toast.getByRole("button", { name: "Dismiss" }).click();
	await expect(toast).toBeHidden();

	// A proof made a moment ago does not open the door: the next one asks again.
	await endButton(page).click();
	await dialog.getByTestId("dialog-confirm").click();
	await expect(proof).toBeVisible();
	expect(stand.refusals).toBe(3);
	await page.keyboard.press("Escape");
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(endButton(page)).toBeFocused();
	expect(stand.ended).toBe(1);
});

test("a failure is read in the dialog and ends nothing", async ({ page }) => {
	await localAdmin(page, "incident-sessions-failed");
	await page.route("**/admin/incident/end-sessions", (route) =>
		route.fulfill({
			status: 500,
			json: { code: "INTERNAL", message: "Sessions could not be ended." },
		}),
	);
	await page.goto("/admin/users");
	await endButton(page).click();
	const dialog = endDialog(page);
	await dialog.getByTestId("dialog-confirm").click();
	await expect(dialog.getByRole("alert")).toHaveText("Sessions could not be ended.");
	await expect(page.getByText("Every other session has ended")).toHaveCount(0);
	await shot(dialog, "end-sessions-error-dark");
	await expectNoViolations(page, '[role="alertdialog"]');
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(endButton(page)).toBeFocused();
});

test("the button and its dialog reflow at 320 px", async ({ page }) => {
	await localAdmin(page, "incident-sessions-narrow");
	await page.goto("/admin/users");
	await expect(endButton(page)).toBeVisible({ timeout: 15_000 });
	await expectReflowAt320(page);
	await shot(page, "end-sessions-320-dark");
	await endButton(page).click();
	await expect(endDialog(page)).toBeVisible();
	await expectReflowAt320(page);
	await shot(page, "end-sessions-dialog-320-dark");
});

test("a student is refused, and keeps their own session", async ({ browser }) => {
	const context = await browser.newContext();
	await createStudent(context);
	const page = await context.newPage();
	await page.goto("/");
	const refused = await page.request.post("/admin/incident/end-sessions", { data: {} });
	expect(refused.status()).toBe(403);
	expect((await page.request.get("/auth/me")).status()).toBe(200);
	await context.close();
});
