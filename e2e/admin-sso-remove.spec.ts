import * as crypto from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { dexSubject } from "../packages/auth/dist/dex-subject.js";
import {
	expectNoViolations,
	expectReflowAt320,
	openAdmin,
	query,
	WEB_ORIGIN,
} from "./helpers";

/**
 * Remove for a single sign-on or LDAP account on the Users tab (SPEC.md
 * sections 20.1, 24.13): typed by name, it disables the account for good,
 * and the account is never offered Remove or Enable again. Every test seeds
 * its own account.
 */

const SHOTS = process.env.E2E_SHOTS_DIR;
const LDAP_DIRECTORY = "ldap:ad.example.edu:636/ou=people,dc=example,dc=edu";

/** An LDAP account bound to the directory, with a workspace-free row; returns its name and id. */
async function ldapAccount(): Promise<{ name: string; id: string }> {
	const suffix = crypto.randomUUID().slice(0, 8);
	const name = `Lee Directory ${suffix}`;
	const [row] = await query<{ id: string }>(
		`INSERT INTO users (oidc_issuer, oidc_subject, display_name, email, role, upstream_issuer)
		 VALUES ('urn:portikus:dex', $1, $2, $3, 'student', $4) RETURNING id`,
		[
			dexSubject(`uid=lee-${suffix},ou=People,dc=example,dc=edu`, "ldap"),
			name,
			`lee-${suffix}@example.edu`,
			LDAP_DIRECTORY,
		],
	);
	if (!row) throw new Error("no account");
	return { name, id: row.id };
}

async function account(id: string) {
	const [row] = await query<{
		upstream_issuer: string | null;
		disabled_at: Date | null;
	}>("SELECT upstream_issuer, disabled_at FROM users WHERE id = $1", [id]);
	return row;
}

/** Filter the Users list down to the account and open its menu by keyboard. */
async function openMenu(page: Page, who: { name: string; id: string }) {
	await page.getByTestId("admin-filter-text").fill(who.name);
	const button = page.getByTestId(`account-menu-${who.id}`);
	await button.focus();
	await page.keyboard.press("Enter");
	const menu = page.getByRole("menu", { name: `Actions for ${who.name}` });
	await expect(menu).toBeVisible();
	return { button, menu };
}

test("Remove user… is typed by name, disables the account for good and keeps it listed", async ({
	page,
}) => {
	const lee = await ldapAccount();
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	const { button, menu } = await openMenu(page, lee);
	const remove = menu.getByRole("menuitem", { name: "Remove user…" });
	// Heaviest last, after a separator.
	await expect(menu.getByRole("menuitem").last()).toHaveText("Remove user…");
	if (SHOTS) await page.screenshot({ path: `${SHOTS}/sso-remove-menu-dark.png` });
	await expectNoViolations(page, "[role=menu]");

	// Escape from the dialog returns the keyboard to the row's menu button.
	await page.keyboard.press("End");
	await expect(remove).toBeFocused();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("alertdialog", { name: `Remove ${lee.name}?` });
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText("cannot be enabled again");
	await expect(dialog).toContainText("The workspace stays for you to archive");
	await expect(dialog).toContainText("carry the accounts over on the Sign-in tab");
	if (SHOTS) await dialog.screenshot({ path: `${SHOTS}/sso-remove-dialog-dark.png` });
	await expectNoViolations(page, "[data-testid=sso-remove-dialog]");
	await page.emulateMedia({ colorScheme: "light" });
	if (SHOTS) await dialog.screenshot({ path: `${SHOTS}/sso-remove-dialog-light.png` });
	await expectNoViolations(page, "[data-testid=sso-remove-dialog]");
	await page.emulateMedia({ colorScheme: "dark" });
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(button).toBeFocused();
	expect(await account(lee.id)).toMatchObject({
		upstream_issuer: LDAP_DIRECTORY,
		disabled_at: null,
	});

	await openMenu(page, lee);
	await page.getByRole("menuitem", { name: "Remove user…" }).click();
	const confirm = dialog.getByRole("button", { name: "Remove" });
	await expect(confirm).toBeDisabled();
	await dialog.getByLabel(`Type ${lee.name} to confirm`).fill(lee.name);
	await confirm.click();
	await expect(page.getByText(`${lee.name} removed`, { exact: true })).toBeVisible();
	await expect(dialog).toHaveCount(0);
	expect(await account(lee.id)).toMatchObject({
		upstream_issuer: "removed",
		disabled_at: expect.any(Date),
	});
	const audit = await query<{ metadata: Record<string, unknown> }>(
		"SELECT metadata FROM audit_events WHERE action = 'user.removed' AND target = $1",
		[lee.id],
	);
	expect(audit).toEqual([{ metadata: expect.objectContaining({ connector: "ldap" }) }]);

	// Still listed, disabled, and offered neither Remove nor Enable again.
	const row = page.getByTestId(`account-row-${lee.id}`);
	await expect(row.getByText("Disabled", { exact: true })).toBeVisible();
	const after = await openMenu(page, lee);
	await expect(after.menu.getByRole("menuitem", { name: "Remove user…" })).toHaveCount(
		0,
	);
	await expect(
		after.menu.getByRole("menuitem", { name: "Enable account…" }),
	).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expectReflowAt320(page);

	// The API refuses an Enable all the same.
	const enable = await page.request.post(`/admin/users/${lee.id}/enable`, {
		headers: { origin: WEB_ORIGIN },
	});
	expect(enable.status()).toBe(409);
	expect(await enable.json()).toMatchObject({ code: "ACCOUNT_REMOVED" });
});

test("a refused Remove says why in the dialog and changes nothing", async ({
	page,
}) => {
	const lee = await ldapAccount();
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	await openMenu(page, lee);
	await page.getByRole("menuitem", { name: "Remove user…" }).click();
	const dialog = page.getByRole("alertdialog", { name: `Remove ${lee.name}?` });
	await dialog.getByLabel(`Type ${lee.name} to confirm`).fill(lee.name);
	// Removed elsewhere meanwhile, so the API answers 409.
	await query("UPDATE users SET upstream_issuer = 'removed' WHERE id = $1", [lee.id]);
	await dialog.getByRole("button", { name: "Remove" }).click();
	const error = dialog.getByTestId("sso-remove-error");
	await expect(error).toContainText("removed already");
	if (SHOTS) await dialog.screenshot({ path: `${SHOTS}/sso-remove-error-dark.png` });
	await expectNoViolations(page, "[data-testid=sso-remove-dialog]");
	expect(await account(lee.id)).toMatchObject({ disabled_at: null });
});
