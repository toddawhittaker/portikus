import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
	addSession,
	createStudent,
	DEX_ACCOUNT_ISSUER,
	expectNoViolations,
	expectReflowAt320,
	gotoAdmin,
	loginAs,
	proveStepUp,
	query,
	stepUpDialog,
} from "./helpers";
import {
	codeField,
	followStaffOnly,
	localAdmin,
	shot,
	standInForIncident,
} from "./incident-helpers";

/**
 * The staff-only switch and the page a student meets while it is on (SPEC.md
 * sections 5.1, 5.3, 20.1 and 24.11). The switch is site-wide, so these tests
 * never flip the real one: the browser is given the API's answers instead
 * (e2e/incident-helpers.ts), and the real API is asked only what changes
 * nothing, that `/auth/me` carries `staffOnly: false` for everyone while it is
 * off. The step-up proof itself is always the real one.
 */

// Each proof takes a fresh one-time code, which may wait for the next 30-second step.
test.describe.configure({ timeout: 120_000 });

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
});

const staffSwitch = (page: Page) => page.getByTestId("incident-staff-only-switch");

test("is switched on and off from Settings, by keyboard, with a proof each time", async ({
	page,
}) => {
	const { app } = await localAdmin(page, "incident-staff");
	const stand = await standInForIncident(page);
	await page.goto("/admin/settings");
	await expect(page.getByTestId("settings-incident")).toBeVisible({ timeout: 15_000 });
	const staff = staffSwitch(page);
	await expect(staff).toHaveAttribute("aria-checked", "false");
	await shot(page.getByTestId("settings-incident"), "staff-only-off-dark");

	// Space asks; nothing has changed, and Escape gives focus back to the switch.
	await staff.focus();
	await page.keyboard.press("Space");
	const dialog = page.getByRole("alertdialog", {
		name: "Open Portikus to staff only?",
	});
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText("Workspaces keep running and nothing is deleted");
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await shot(dialog, "staff-only-confirm-dark");
	await expectNoViolations(page, '[role="alertdialog"]');
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, '[role="alertdialog"]');
	await page.emulateMedia({ colorScheme: "dark" });
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(staff).toBeFocused();
	await expect(staff).toHaveAttribute("aria-checked", "false");
	expect(stand.refusals).toBe(0);

	// Confirm; the proof is asked for this action, and cancelling it changes nothing.
	await page.keyboard.press("Space");
	await page.keyboard.press("Tab");
	await expect(dialog.getByTestId("dialog-confirm")).toBeFocused();
	await page.keyboard.press("Enter");
	const proof = stepUpDialog(page);
	await expect(proof).toBeVisible();
	await expect(proof).toContainText("before changing staff-only mode");
	await shot(proof, "staff-only-step-up-dark");
	await page.keyboard.press("Escape");
	await expect(proof).toBeHidden();
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("alert")).toHaveCount(0);
	expect(stand.puts).toEqual([]);

	// A wrong code is read on its field; the right one turns it on.
	await dialog.getByTestId("dialog-confirm").click();
	await codeField(page).fill("000000");
	await codeField(page).press("Enter");
	await expect(codeField(page)).toHaveAccessibleDescription(/That code is not right/);
	expect(stand.puts).toEqual([]);
	await proveStepUp(page, app);
	await expect(page.getByText("Staff only is on", { exact: true })).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(staff).toBeFocused();
	await expect(staff).toHaveAttribute("aria-checked", "true");
	await expect(page.getByTestId("incident-staff-only-active")).toContainText(
		"students see a message and Sign out",
	);
	expect(stand.puts).toEqual([true]);
	// Saved on its own: the page's Saves have nothing to save.
	await expect(page.getByRole("button", { name: "Save stop times" })).toHaveAttribute(
		"aria-disabled",
		"true",
	);
	await shot(page.getByTestId("settings-incident"), "staff-only-on-dark");
	await expectNoViolations(page, '[data-testid="settings-incident"]');
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page, '[data-testid="settings-incident"]');
	await page.emulateMedia({ colorScheme: "dark" });

	// Turning it off asks again, with its own words, and the proof for it.
	await staff.focus();
	await page.keyboard.press("Space");
	const back = page.getByRole("alertdialog", { name: "Let students back in?" });
	await expect(back).toBeVisible();
	await back.getByRole("button", { name: "Turn off staff only" }).click();
	await expect(proof).toBeVisible();
	await proveStepUp(page, app);
	await expect(page.getByText("Staff only is off", { exact: true })).toBeVisible();
	await expect(staff).toHaveAttribute("aria-checked", "false");
	await expect(staff).toBeFocused();
	expect(stand.puts).toEqual([true, false]);
});

test("a refusal is read in the dialog and the switch stays where it was", async ({
	page,
}) => {
	await localAdmin(page, "incident-staff-refused");
	await page.route("**/admin/incident/staff-only", (route) =>
		route.fulfill({
			status: 404,
			json: { code: "NOT_FOUND", message: "Settings are not ready yet." },
		}),
	);
	await page.goto("/admin/settings");
	const staff = staffSwitch(page);
	await expect(staff).toBeVisible({ timeout: 15_000 });
	await staff.click();
	const dialog = page.getByRole("alertdialog", {
		name: "Open Portikus to staff only?",
	});
	await dialog.getByRole("button", { name: "Turn on staff only" }).click();
	await expect(dialog.getByRole("alert")).toHaveText("Settings are not ready yet.");
	await expect(staff).toHaveAttribute("aria-checked", "false");
	await shot(dialog, "staff-only-error-dark");
	await expectNoViolations(page, '[role="alertdialog"]');
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(staff).toBeFocused();
});

test("a student on an open page is moved to the staff-only page, which offers Sign out and nothing else", async ({
	page,
	browser,
}) => {
	const stand = await standInForIncident(page);
	await followStaffOnly(page, stand);
	const student = await createStudent(page.context());
	await page.goto("/");
	await expect(page.getByTestId("me")).toBeVisible({ timeout: 15_000 });
	await expect(page).not.toHaveURL(/staff-only/);

	// The real API says staff only is off, for the student and for staff alike.
	const asked = await page.request.get("/auth/me");
	expect(await asked.json()).toMatchObject({ role: "student", staffOnly: false });
	const adminContext = await browser.newContext();
	const adminPage = await adminContext.newPage();
	await loginAs(adminPage, "carol");
	await gotoAdmin(adminPage);
	expect(await (await adminPage.request.get("/auth/me")).json()).toMatchObject({
		role: "administrator",
		staffOnly: false,
	});
	await expect(adminPage).not.toHaveURL(/staff-only/);
	const instructorContext = await browser.newContext();
	const instructorPage = await instructorContext.newPage();
	const subject = `e2e-${randomUUID()}`;
	const [instructor] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ($1, $2, $3, 'E2E Instructor', 'instructor') returning id`,
		[DEX_ACCOUNT_ISSUER, subject, `${subject}@example.edu`],
	);
	if (!instructor) throw new Error("could not create the instructor");
	await addSession(instructorContext, instructor.id);
	await instructorPage.goto("/");
	await expect(instructorPage.getByTestId("me")).toBeVisible({ timeout: 15_000 });
	await expect(instructorPage).not.toHaveURL(/staff-only/);
	expect(await (await instructorPage.request.get("/auth/me")).json()).toMatchObject({
		role: "instructor",
		staffOnly: false,
	});
	await adminContext.close();
	await instructorContext.close();

	// The administrator turns it on: the open page reads the session when it
	// next gains focus, and the student lands on the page.
	stand.staffOnly = true;
	await expect
		.poll(
			async () => {
				await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
				return new URL(page.url()).pathname;
			},
			{ timeout: 20_000 },
		)
		.toBe("/staff-only");
	const heading = page.getByRole("heading", {
		level: 1,
		name: "Portikus is open to staff only right now",
	});
	await expect(heading).toBeFocused();
	const content = page.getByTestId("page-staff-only");
	await expect(content).toContainText("Your work is kept");
	await expect(content).toContainText("Try again later");
	// Nothing to follow: no downloads, no projects, no way into the workspace.
	await expect(content.getByRole("link")).toHaveCount(0);
	await expect(content.getByRole("button")).toHaveCount(1);
	await expect(page).toHaveTitle(/Staff only/);
	await shot(page, "staff-only-page-dark");
	await expectNoViolations(page);
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page);
	await shot(page, "staff-only-page-light");
	await page.emulateMedia({ colorScheme: "dark" });
	await expectReflowAt320(page);
	await shot(page, "staff-only-page-320-dark");
	await page.setViewportSize({ width: 1280, height: 720 });

	// Every other student page lands here too, with nothing before it.
	await page.goto(`/workspaces/${student.workspaceId}`);
	await expect(page).toHaveURL(/\/staff-only$/);
	await page.goto("/admin");
	await expect(page).toHaveURL(/\/staff-only$/);
	await expect(heading).toBeVisible();

	// Switched off, the next visit goes to the workspace; the page itself lets go.
	stand.staffOnly = false;
	await page.goto("/staff-only");
	await expect(page.getByTestId("me")).toBeVisible({ timeout: 15_000 });
	await expect(page).not.toHaveURL(/staff-only/);
});

test("a student who signs in while it is on lands on the page and signs out from the keyboard", async ({
	page,
}) => {
	const stand = await standInForIncident(page);
	stand.staffOnly = true;
	await followStaffOnly(page, stand);
	await loginAs(page, "alice");
	await expect(page).toHaveURL(/\/staff-only$/);
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
	// Sign out is the one control on the page, and it works from the keyboard.
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Sign out" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page.getByTestId("signin")).toBeVisible({ timeout: 15_000 });
	expect((await page.request.get("/auth/me")).status()).toBe(401);
});
