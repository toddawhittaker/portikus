import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	API_ORIGIN,
	addAuthenticatorApp,
	createLocalPasswordAdmin,
	DEX_ACCOUNT_ISSUER,
	expectNoViolations,
	gotoAdmin,
	openAdmin,
	query,
	toast,
} from "./helpers";

/**
 * What a key changed, and undoing it (SPEC.md section 20.4, "Staff changes
 * made with a key"; issue 2413): a destructive key grants a person the
 * instructor role over HTTP, and revoking or expiring the key lists the grant
 * with an undo box ticked by default. Each test makes its own key and its own
 * students, so parallel tests never see each other's changes. Carol signs in
 * through the mock provider, so she is exempt from the step-up check.
 */

test.beforeEach(async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
});

async function openKeys(page: Page): Promise<Locator> {
	await page.getByTestId("me").click();
	await page.getByRole("menuitem", { name: "Settings" }).click();
	const dialog = page.getByTestId("dialog-editor-settings");
	await dialog.getByRole("button", { name: "API keys", exact: true }).click();
	await expect(dialog.getByRole("heading", { name: "Your API keys" })).toBeVisible();
	return dialog;
}

/** Create a destructive key in Settings and return its secret. */
async function createDestructiveKey(dialog: Locator, name: string): Promise<string> {
	await dialog.getByRole("button", { name: "Create an API key" }).click();
	await dialog.getByLabel("Name").fill(name);
	await dialog.getByRole("radio", { name: /^Destructive/ }).check();
	await dialog.getByTestId("api-key-create-submit").click();
	const secret = (await dialog.getByTestId("api-key-secret-value").textContent()) ?? "";
	await dialog.getByTestId("api-key-secret-done").click();
	return secret;
}

/** A student account with a name of its own to grant a role to. */
async function student(): Promise<{ id: string; name: string }> {
	const name = `Undo ${randomUUID().slice(0, 8)}`;
	const [row] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ($1, $2, $3, $4, 'student') returning id`,
		[DEX_ACCOUNT_ISSUER, `e2e-${randomUUID()}`, `${randomUUID()}@e2e.test`, name],
	);
	if (!row) throw new Error("could not create the student");
	return { id: row.id, name };
}

async function roleOf(userId: string): Promise<string> {
	const [row] = await query<{ role: string }>("select role from users where id = $1", [
		userId,
	]);
	return row?.role ?? "missing";
}

/** The key makes a staff change over HTTP, as a leaked key would. */
async function grantInstructor(
	request: import("@playwright/test").APIRequestContext,
	secret: string,
	userId: string,
): Promise<void> {
	const response = await request.post(
		`${API_ORIGIN}/admin/users/${userId}/make-instructor`,
		{
			headers: { authorization: `Bearer ${secret}` },
		},
	);
	expect(response.status()).toBe(200);
	expect(await roleOf(userId)).toBe("instructor");
}

function keyRow(dialog: Locator, name: string): Locator {
	return dialog.getByRole("listitem").filter({ hasText: name });
}

test("revoking a key lists the grant it made, and undoing it takes the role back", async ({
	page,
	request,
}) => {
	await openAdmin(page);
	const dialog = await openKeys(page);
	const name = `Leaky ${randomUUID().slice(0, 8)}`;
	const secret = await createDestructiveKey(dialog, name);
	const grantee = await student();
	await grantInstructor(request, secret, grantee.id);

	await keyRow(dialog, name).getByRole("button", { name: "Revoke…" }).click();
	const confirm = page.getByTestId("api-key-revoke-confirm");
	const group = confirm.getByRole("group", {
		name: /Staff changes made with this key/,
	});
	const box = group.getByRole("checkbox", {
		name: `Made ${grantee.name} an instructor`,
	});
	await expect(box).toBeChecked();
	await expect(group.getByRole("checkbox")).toHaveCount(1);
	await confirm.getByRole("button", { name: "Revoke key and undo 1 change" }).click();

	await expect(confirm).toBeHidden();
	await expect(keyRow(dialog, name).getByTestId("api-key-state")).toHaveText("Revoked");
	await expect(dialog.getByTestId("api-keys-status")).toHaveText(
		`${name} revoked. Undid 1 change.`,
	);
	await expect(dialog.getByTestId("api-keys-not-undone")).toHaveCount(0);
	expect(await roleOf(grantee.id)).toBe("student");
	// The key is dead: it cannot grant again.
	const again = await request.post(
		`${API_ORIGIN}/admin/users/${grantee.id}/make-instructor`,
		{
			headers: { authorization: `Bearer ${secret}` },
		},
	);
	expect(again.status()).toBe(401);
	// Undoing wrote its own audit row, naming the key.
	const [audit] = await query<{ n: string }>(
		`select count(*) as n from audit_events
		 where target like '%' || $1 || '%' and metadata ->> 'undoes' is not null`,
		[grantee.id],
	);
	expect(Number(audit?.n)).toBeGreaterThan(0);
	// Focus stays on the key rather than falling to the page.
	await expect(keyRow(dialog, name).getByRole("heading", { name })).toBeFocused();
});

test("a change left unticked stays in effect after the key is revoked", async ({
	page,
	request,
}) => {
	await openAdmin(page);
	const dialog = await openKeys(page);
	const name = `Partial ${randomUUID().slice(0, 8)}`;
	const secret = await createDestructiveKey(dialog, name);
	const kept = await student();
	const undone = await student();
	await grantInstructor(request, secret, kept.id);
	await grantInstructor(request, secret, undone.id);

	await keyRow(dialog, name).getByRole("button", { name: "Revoke…" }).click();
	const confirm = page.getByTestId("api-key-revoke-confirm");
	const group = confirm.getByRole("group", {
		name: /Staff changes made with this key/,
	});
	await expect(group.getByRole("checkbox")).toHaveCount(2);
	await expect(
		confirm.getByRole("button", { name: "Revoke key and undo 2 changes" }),
	).toBeVisible();

	// Keyboard: the box is a native checkbox, so Space unticks it.
	const keptBox = group.getByRole("checkbox", {
		name: `Made ${kept.name} an instructor`,
	});
	await keptBox.focus();
	await page.keyboard.press("Space");
	await expect(keptBox).not.toBeChecked();
	await confirm.getByRole("button", { name: "Revoke key and undo 1 change" }).click();

	await expect(dialog.getByTestId("api-keys-status")).toHaveText(
		`${name} revoked. Undid 1 change.`,
	);
	expect(await roleOf(undone.id)).toBe("student");
	expect(await roleOf(kept.id)).toBe("instructor");
	await query("update users set role = 'student' where id = $1", [kept.id]);
});

test("a key that changed nothing shows a plain confirm, and Escape sends nothing", async ({
	page,
}) => {
	await openAdmin(page);
	const dialog = await openKeys(page);
	const name = `Quiet ${randomUUID().slice(0, 8)}`;
	await createDestructiveKey(dialog, name);
	await keyRow(dialog, name).getByRole("button", { name: "Revoke…" }).click();
	const confirm = page.getByTestId("api-key-revoke-confirm");
	await expect(
		confirm.getByRole("button", { name: "Revoke key", exact: true }),
	).not.toHaveAttribute("aria-disabled", "true");
	await expect(confirm.getByRole("group")).toHaveCount(0);
	await expect(confirm).not.toContainText("Staff changes");
	await page.keyboard.press("Escape");
	await expect(confirm).toBeHidden();
	await expect(keyRow(dialog, name).getByTestId("api-key-state")).toHaveText("Active");
	await expect(keyRow(dialog, name).getByRole("heading", { name })).toBeFocused();
});

test("the administrators' tab lists the same grant on Expire and Revoke, and undoes it", async ({
	page,
	request,
}) => {
	await openAdmin(page);
	const dialog = await openKeys(page);
	const name = `Admin view ${randomUUID().slice(0, 8)}`;
	const secret = await createDestructiveKey(dialog, name);
	const first = await student();
	const second = await student();
	await grantInstructor(request, secret, first.id);
	await page.keyboard.press("Escape");
	await page.goto("/admin/keys");
	await expect(page.getByTestId("api-keys-table")).toBeVisible({ timeout: 15_000 });
	const row = page
		.getByTestId("api-keys-table")
		.getByRole("row")
		.filter({ hasText: name });

	// Expire lists it; Cancel changes nothing.
	await row.getByRole("button", { name: "Expire…" }).click();
	const confirm = page.getByTestId("api-keys-confirm");
	await expect(
		confirm.getByRole("checkbox", { name: `Made ${first.name} an instructor` }),
	).toBeChecked();
	await confirm.getByRole("button", { name: "Cancel" }).click();
	await expect(confirm).toBeHidden();
	expect(await roleOf(first.id)).toBe("instructor");

	// Another grant arrives before the revoke; the list is asked for again.
	await grantInstructor(request, secret, second.id);
	await row.getByRole("button", { name: "Revoke…" }).click();
	await expect(confirm.getByRole("checkbox")).toHaveCount(2);
	await confirm
		.getByRole("checkbox", { name: `Made ${second.name} an instructor` })
		.uncheck();
	await confirm.getByRole("button", { name: "Revoke key and undo 1 change" }).click();
	await expect(confirm).toBeHidden();
	await expect(toast(page, "1 key revoked. Undid 1 change.")).toBeVisible();
	await expect(row.getByText("Revoked", { exact: true })).toBeVisible();
	expect(await roleOf(first.id)).toBe("student");
	expect(await roleOf(second.id)).toBe("instructor");
	await query("update users set role = 'student' where id = $1", [second.id]);
});

test("the create form offers a destructive key only 7 or 30 days", async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	await createLocalPasswordAdmin(context, {
		prefix: "undo-local",
		displayName: "Local Period Admin",
		mustChange: false,
	});
	await gotoAdmin(page);
	// Enrolling a factor opens the 30-minute window, so the form asks no code.
	await addAuthenticatorApp(page);
	const dialog = await openKeys(page);
	await dialog.getByRole("button", { name: "Create an API key" }).click();
	const periods = dialog.getByRole("group", { name: "Expires after" });
	await expect(periods.getByRole("radio")).toHaveCount(4);

	// Read and write keep "never"; choosing it, then destructive, moves it to 30 days.
	await periods.getByRole("radio", { name: "Never" }).check();
	await dialog.getByRole("radio", { name: /^Write/ }).check();
	await expect(periods.getByRole("radio", { name: "Never" })).toBeChecked();
	await dialog.getByRole("radio", { name: /^Destructive/ }).check();
	await expect(periods.getByRole("radio")).toHaveCount(2);
	await expect(periods.getByRole("radio", { name: "Never" })).toHaveCount(0);
	await expect(periods.getByRole("radio", { name: "90 days" })).toHaveCount(0);
	await expect(periods.getByRole("radio", { name: "30 days" })).toBeChecked();
	await expect(periods).toHaveAccessibleDescription(/lasts 30 days at most/);

	// 7 days can be chosen, and the key is made with it.
	await periods.getByRole("radio", { name: "7 days" }).check();
	const name = `Short ${randomUUID().slice(0, 8)}`;
	await dialog.getByLabel("Name").fill(name);
	await dialog.getByTestId("api-key-create-submit").click();
	await expect(dialog.getByTestId("api-key-secret")).toBeVisible();
	const [made] = await query<{ scope: string; period_days: number }>(
		"select scope, period_days from api_keys where name = $1",
		[name],
	);
	expect(made).toEqual({ scope: "destructive", period_days: 7 });
	await expectNoViolations(page, "[data-testid=dialog-editor-settings]");
});

for (const colorScheme of ["dark", "light"] as const) {
	test(`the revoke and expire lists have no axe violations in ${colorScheme}`, async ({
		page,
		request,
	}) => {
		await page.emulateMedia({ colorScheme });
		await openAdmin(page);
		const dialog = await openKeys(page);
		const name = `A11y undo ${randomUUID().slice(0, 8)}`;
		const secret = await createDestructiveKey(dialog, name);
		const grantee = await student();
		await grantInstructor(request, secret, grantee.id);

		await keyRow(dialog, name).getByRole("button", { name: "Revoke…" }).click();
		const confirm = page.getByTestId("api-key-revoke-confirm");
		await expect(confirm.getByRole("checkbox")).toBeVisible();
		await expectNoViolations(page, "[data-testid=api-key-revoke-confirm]");
		await page.keyboard.press("Escape");
		await expect(confirm).toBeHidden();

		await page.keyboard.press("Escape");
		await page.goto("/admin/keys");
		await expect(page.getByTestId("api-keys-table")).toBeVisible({ timeout: 15_000 });
		const row = page
			.getByTestId("api-keys-table")
			.getByRole("row")
			.filter({ hasText: name });
		await row.getByRole("button", { name: "Revoke…" }).click();
		const adminConfirm = page.getByTestId("api-keys-confirm");
		await expect(adminConfirm.getByRole("checkbox")).toBeVisible();
		await expectNoViolations(page, "[data-testid=api-keys-confirm]");
		await adminConfirm.getByRole("button", { name: /^Revoke key and undo/ }).click();
		await expect(row.getByText("Revoked", { exact: true })).toBeVisible();
		await expectNoViolations(page, "main");
	});
}
