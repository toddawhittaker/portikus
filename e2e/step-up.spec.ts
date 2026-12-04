import * as crypto from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	addAuthenticatorApp,
	createLocalPasswordAdmin,
	DEX_ACCOUNT_ISSUER,
	expectNoViolations,
	gotoAdmin,
	lapseStepUp,
	openAdmin,
	openDetail,
	proveStepUp,
	query,
	stepUpDialog,
	type TestAuthenticator,
} from "./helpers";

/**
 * The step-up proof for sensitive actions (SPEC.md section 5.3): a Dex
 * local-password administrator with an authenticator app is asked for a
 * code once the 30-minute window has lapsed, and the action then goes
 * through; an open window asks nothing; Cancel changes nothing; an SSO
 * administrator is never asked. Each test has its own account and target.
 * The every-time actions are in admin-root-shell.spec.ts and
 * admin-backup-key.spec.ts, the assistant card in assistant-admin.spec.ts.
 */

// Each proof takes a fresh one-time code, which may wait for the next 30-second step.
test.describe.configure({ timeout: 90_000 });

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
});

async function localAdmin(
	page: Page,
	prefix: string,
): Promise<{ userId: string; app: TestAuthenticator }> {
	const userId = await createLocalPasswordAdmin(page.context(), {
		prefix,
		displayName: "Step Up Admin",
		mustChange: false,
	});
	await gotoAdmin(page);
	const app = await addAuthenticatorApp(page);
	return { userId, app };
}

/** A student account with a name of its own, to grant a role to. */
async function student(): Promise<{ id: string; name: string }> {
	const name = `Step ${crypto.randomUUID().slice(0, 8)}`;
	const [row] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ($1, $2, $3, $4, 'student') returning id`,
		[
			DEX_ACCOUNT_ISSUER,
			`e2e-${crypto.randomUUID()}`,
			`${crypto.randomUUID()}@e2e.test`,
			name,
		],
	);
	if (!row) throw new Error("could not create the student");
	return { id: row.id, name };
}

async function roleOf(userId: string): Promise<string | undefined> {
	const [row] = await query<{ role: string }>("select role from users where id = $1", [
		userId,
	]);
	return row?.role;
}

/** Open the student's details and confirm Promote. */
async function promote(page: Page, target: { name: string }): Promise<void> {
	await page.goto("/admin");
	const panel = await openDetail(page, target.name, { tab: "Account" });
	await panel
		.getByRole("button", { name: `Promote ${target.name} to administrator` })
		.click();
	await page
		.getByRole("alertdialog", { name: `Make ${target.name} an administrator?` })
		.getByRole("button", { name: "Promote" })
		.click();
}

async function openSettings(page: Page, section: string): Promise<Locator> {
	await page.getByTestId("me").click();
	await page.getByRole("menuitem", { name: "Settings" }).click();
	const dialog = page.getByTestId("dialog-editor-settings");
	await dialog.getByRole("button", { name: section, exact: true }).click();
	return dialog;
}

test("a role grant after the window lapses asks for the second factor, then goes through", async ({
	page,
}) => {
	const { userId, app } = await localAdmin(page, "step-up-grant");
	const target = await student();
	await lapseStepUp(userId);
	await promote(page, target);

	const dialog = stepUpDialog(page);
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText(
		"For your security, confirm it's you before making this change.",
	);
	const code = dialog.getByLabel("Two-step sign-in code");
	await expect(code).toBeFocused();
	await expectNoViolations(page, '[data-testid="step-up-dialog"]');

	// A wrong code is announced on the field and nothing happens yet.
	await code.fill("000000");
	await code.press("Enter");
	await expect(code).toHaveAccessibleDescription(/That code is not right/);
	await expect(code).toBeFocused();
	expect(await roleOf(target.id)).toBe("student");

	await proveStepUp(page, app);
	await expect(page.getByTestId(`account-role-${target.id}`)).toHaveText(
		"Administrator (granted)",
	);
	expect(await roleOf(target.id)).toBe("administrator");
});

test("a fresh window does not ask", async ({ page }) => {
	const { userId, app } = await localAdmin(page, "step-up-fresh");
	const target = await student();
	// A proof made just now opens the window.
	await lapseStepUp(userId);
	await promote(page, target);
	await proveStepUp(page, app);
	await expect(page.getByTestId(`account-role-${target.id}`)).toHaveText(
		"Administrator (granted)",
	);

	const second = await student();
	await promote(page, second);
	await expect(page.getByTestId(`account-role-${second.id}`)).toHaveText(
		"Administrator (granted)",
	);
	await expect(stepUpDialog(page)).toHaveCount(0);
});

test("Cancel changes nothing", async ({ page }) => {
	const { userId } = await localAdmin(page, "step-up-cancel");
	const target = await student();
	await lapseStepUp(userId);
	await promote(page, target);

	const dialog = stepUpDialog(page);
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(page.getByTestId(`account-role-${target.id}`)).toHaveText("Student");
	expect(await roleOf(target.id)).toBe("student");
	// The keyboard is back in the page, not lost to the body.
	expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(
		true,
	);

	// Cancel on the button does the same.
	await promote(page, target);
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	expect(await roleOf(target.id)).toBe("student");
});

test("switching account email after the window lapses asks for the second factor, then saves", async ({
	page,
}) => {
	const { userId, app } = await localAdmin(page, "step-up-mail");
	await query("update settings set account_email_enabled = false where id = 1");
	try {
		await lapseStepUp(userId);
		await page.goto("/admin/settings");
		await expect(page.getByTestId("notify-loading")).toHaveCount(0, {
			timeout: 15_000,
		});
		const section = page.getByTestId("settings-mail");
		const box = section.getByRole("checkbox", {
			name: "Email password reset and invitation links",
		});
		await expect(box).not.toBeChecked();
		await section.getByText("Email password reset and invitation links").click();
		await section.getByRole("button", { name: "Save email and alerts" }).click();

		await expect(stepUpDialog(page)).toBeVisible();
		const [waiting] = await query<{ on: boolean }>(
			"select account_email_enabled as on from settings where id = 1",
		);
		expect(waiting?.on).toBe(false);
		await proveStepUp(page, app);
		await expect(page.getByTestId("settings-mail-state")).toHaveText("Saved.");
		const [saved] = await query<{ on: boolean }>(
			"select account_email_enabled as on from settings where id = 1",
		);
		expect(saved?.on).toBe(true);
	} finally {
		await query("update settings set account_email_enabled = false where id = 1");
	}
});

test("API keys: a fresh window skips the in-form proof; a lapsed one asks for it again", async ({
	page,
}) => {
	const { userId, app } = await localAdmin(page, "step-up-keys");
	const name = `Step ${crypto.randomUUID().slice(0, 8)}`;
	// The session passed its check just now, so the window is open.
	let settings = await openSettings(page, "API keys");
	await settings.getByRole("button", { name: "Create an API key" }).click();
	await settings.getByLabel("Name").fill(name);
	await expect(settings.getByLabel("Two-step sign-in code")).toHaveCount(0);
	await settings.getByTestId("api-key-create-submit").click();
	await expect(settings.getByTestId("api-key-secret")).toBeVisible();
	await expect(stepUpDialog(page)).toHaveCount(0);
	await settings.getByTestId("api-key-secret-done").click();
	await page.keyboard.press("Escape");
	await expect(settings).toBeHidden();

	// Lapsed: Renew with a new secret asks for the code in its own confirm.
	await lapseStepUp(userId);
	settings = await openSettings(page, "API keys");
	const row = settings.getByTestId(/^api-key-portikus_/).filter({ hasText: name });
	await row.getByRole("button", { name: "Renew with a new secret…" }).click();
	const confirm = page.getByTestId("api-key-rotate-confirm");
	const code = confirm.getByLabel("Two-step sign-in code");
	await expect(code).toBeVisible();
	await code.fill(await app.nextCode());
	await code.press("Enter");
	await expect(settings.getByTestId("api-key-secret")).toBeVisible();
	await expect(stepUpDialog(page)).toHaveCount(0);
	await settings.getByTestId("api-key-secret-done").click();
	await page.keyboard.press("Escape");
	await expect(settings).toBeHidden();

	// Plain Renew has no form of its own, so it asks through the dialog.
	await lapseStepUp(userId);
	settings = await openSettings(page, "API keys");
	await row.getByRole("button", { name: "Renew", exact: true }).click();
	await expect(stepUpDialog(page)).toBeVisible();
	await proveStepUp(page, app);
	await expect(settings.getByTestId("api-keys-status")).toContainText(
		`${name} renewed.`,
	);
});

test("replacing recovery codes asks once the account has a factor", async ({
	page,
}) => {
	const { userId, app } = await localAdmin(page, "step-up-codes");
	await lapseStepUp(userId);
	const settings = await openSettings(page, "Two-factor sign-in");
	await settings.getByRole("button", { name: "Make new recovery codes" }).click();
	const dialog = stepUpDialog(page);
	await expect(dialog).toBeVisible();

	// Cancel makes no codes.
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();
	await expect(settings).toContainText("Cancelled. Nothing was changed.");
	await expect(
		settings.getByRole("heading", { name: "Your new recovery codes" }),
	).toHaveCount(0);

	await settings.getByRole("button", { name: "Make new recovery codes" }).click();
	await proveStepUp(page, app);
	await expect(
		settings.getByRole("heading", { name: "Your new recovery codes" }),
	).toBeVisible();
	await expect(
		settings.getByTestId("recovery-codes").getByRole("listitem"),
	).toHaveCount(10);
});

test("the dialog passes the automated checks in the light theme", async ({ page }) => {
	await page.emulateMedia({ colorScheme: "light" });
	const { userId } = await localAdmin(page, "step-up-light");
	const target = await student();
	await lapseStepUp(userId);
	await promote(page, target);
	await expect(stepUpDialog(page)).toBeVisible();
	await expectNoViolations(page, '[data-testid="step-up-dialog"]');
	await page.keyboard.press("Escape");
});

test("an SSO administrator is never asked", async ({ page }) => {
	await openAdmin(page);
	const target = await student();
	await promote(page, target);
	await expect(page.getByTestId(`account-role-${target.id}`)).toHaveText(
		"Administrator (granted)",
	);
	await expect(stepUpDialog(page)).toHaveCount(0);
	const status = await page.request.get("/me/step-up");
	expect(await status.json()).toMatchObject({ needed: false });
});
