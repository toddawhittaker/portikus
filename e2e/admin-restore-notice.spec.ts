import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import {
	expectNoViolations,
	expectReflowAt320,
	lockSharedState,
	loginAs,
	query,
	routeApi,
	SETTINGS_ROW_LOCK,
	toast,
} from "./helpers";

/**
 * The notice after a whole-server restore (SPEC.md 24.9): administrators see
 * the backup's date and the staff and disabled accounts on every admin page
 * until one of them dismisses it, and the dismissal is audited. The first
 * group seeds the settings row; the rest serve a fixed notice in the browser
 * so no other spec's admin page shows it for long.
 */

test.use({ timezoneId: "UTC", locale: "en-US" });

const BACKUP_DATE = "2026-11-30T02:30:00.000Z";
const DATE_TEXT = "Restored from a backup of Nov 30, 2026, 2:30 AM";

const NOTICE = {
	restoreId: "0b6f4a3e-9a51-4c1e-8f4e-2d6c1a7b9e10",
	backupDate: BACKUP_DATE,
	restoredAt: "2026-12-07T15:04:05.000Z",
	staff: [
		{
			id: "11111111-1111-4111-8111-111111111111",
			displayName: "Ada Administrator",
			email: "ada@example.edu",
			role: "administrator",
			disabledAt: null,
		},
		{
			id: "22222222-2222-4222-8222-222222222222",
			displayName: "Dora Departed",
			email: null,
			role: "instructor",
			disabledAt: "2026-12-01T00:00:00.000Z",
		},
	],
	disabled: [
		{
			id: "22222222-2222-4222-8222-222222222222",
			displayName: "Dora Departed",
			email: null,
			role: "instructor",
			disabledAt: "2026-12-01T00:00:00.000Z",
		},
	],
};

function banner(page: Page) {
	return page.getByRole("region", { name: /^Restored from a backup of / });
}

test.describe("after a restore, from the database", () => {
	test.describe.configure({ mode: "serial" });
	let release: () => Promise<void> = async () => {};
	let restoreId = "";
	let disabledId = "";

	test.beforeAll(async () => {
		// The wait for other workers' holds counts against this hook.
		test.setTimeout(600_000);
		release = await lockSharedState(SETTINGS_ROW_LOCK);
		restoreId = randomUUID();
		const [row] = await query<{ id: string }>(
			`insert into users (oidc_issuer, oidc_subject, display_name, role, disabled_at)
			 values ('https://e2e.invalid', $1, 'Restore Disabled Student', 'student', now())
			 returning id`,
			[`restore-${restoreId}`],
		);
		disabledId = row?.id ?? "";
		await query(
			`update settings set restore_id = $1, restore_backup_date = $2,
			 restored_at = now(), restore_dismissed_at = null, restore_dismissed_by = null
			 where id = 1`,
			[restoreId, BACKUP_DATE],
		);
	});

	test.afterAll(async () => {
		await query(
			"update settings set restore_dismissed_at = coalesce(restore_dismissed_at, now()) where id = 1",
		);
		await query("delete from users where id = $1", [disabledId]);
		await release();
	});

	test("an administrator sees it on every admin page and dismisses it by keyboard", async ({
		page,
	}) => {
		await loginAs(page, "carol");
		await page.goto("/admin/settings");
		const notice = banner(page);
		await expect(notice).toBeVisible({ timeout: 15_000 });
		await expect(notice.getByRole("heading", { level: 2 })).toHaveText(DATE_TEXT);

		await page.goto("/admin/backups");
		await expect(notice).toBeVisible({ timeout: 15_000 });
		const staff = notice.getByTestId("restore-notice-staff");
		await staff.getByText(/^Staff accounts \(\d+\)$/).click();
		await expect(
			staff.getByRole("listitem").filter({ hasText: "Carol Admin" }),
		).toContainText("Administrator");
		const disabled = notice.getByTestId("restore-notice-disabled");
		await disabled.getByText(/^Disabled accounts \(\d+\)$/).click();
		await expect(
			disabled.getByRole("listitem").filter({ hasText: "Restore Disabled Student" }),
		).toBeVisible();

		const dismiss = notice.getByRole("button", { name: "Dismiss" });
		await dismiss.focus();
		await page.keyboard.press("Enter");
		await expect(notice).toHaveCount(0);
		await expect(page.locator("[data-admin-heading]")).toBeFocused();

		const rows = await query<{ actor: string; metadata: { restoreId: string } }>(
			`select actor, metadata from audit_events
			 where action = 'restore.notice_dismissed' and metadata->>'restoreId' = $1`,
			[restoreId],
		);
		const [carol] = await query<{ id: string }>(
			"select id from users where oidc_subject = 'carol'",
		);
		expect(rows).toEqual([
			{ actor: `user:${carol?.id}`, metadata: expect.objectContaining({ restoreId }) },
		]);

		await page.reload();
		await expect(page.locator("[data-admin-heading]")).toBeVisible({ timeout: 15_000 });
		await expect(banner(page)).toHaveCount(0);
	});

	test("a student never reaches it", async ({ page }) => {
		await loginAs(page, "alice");
		const answer = await page.request.get("/admin/restore-notice");
		expect(answer.status()).toBe(403);
	});
});

async function serveNotice(page: Page) {
	let dismissed = false;
	await routeApi(page, "**/admin/restore-notice", (route) =>
		route.fulfill({ json: { notice: dismissed ? null : NOTICE } }),
	);
	await routeApi(page, "**/admin/restore-notice/dismiss", (route) => {
		dismissed = true;
		return route.fulfill({ status: 204 });
	});
}

for (const colorScheme of ["light", "dark"] as const) {
	test.describe(`in the ${colorScheme} theme`, () => {
		test.beforeEach(async ({ page }) => {
			await page.emulateMedia({ colorScheme });
			await serveNotice(page);
			await loginAs(page, "carol");
			await page.goto("/admin/health");
			await expect(banner(page)).toBeVisible({ timeout: 15_000 });
		});

		test("the notice, closed and open, has no violations", async ({ page }) => {
			await expectNoViolations(page, "[data-testid='restore-notice']");
			const notice = banner(page);
			// Each list opens from the keyboard.
			await notice.getByText("Staff accounts (2)").focus();
			await page.keyboard.press("Enter");
			await notice.getByText("Disabled accounts (1)").focus();
			await page.keyboard.press("Space");
			await expect(notice.getByRole("listitem")).toHaveText([
				"Ada Administrator, ada@example.edu, Administrator",
				"Dora Departed, Instructor, disabled Dec 1, 2026",
				"Dora Departed, disabled Dec 1, 2026",
			]);
			await expectNoViolations(page, "[data-testid='restore-notice']");
		});

		test("it reflows at 320 px", async ({ page }) => {
			await expectReflowAt320(page);
			await expect(banner(page).getByRole("button", { name: "Dismiss" })).toBeVisible();
		});
	});
}

test("a failed dismissal keeps the notice and says so", async ({ page }) => {
	await routeApi(page, "**/admin/restore-notice", (route) =>
		route.fulfill({ json: { notice: NOTICE } }),
	);
	await routeApi(page, "**/admin/restore-notice/dismiss", (route) =>
		route.fulfill({ status: 500, json: { error: { code: "INTERNAL", message: "x" } } }),
	);
	await loginAs(page, "carol");
	await page.goto("/admin/health");
	await banner(page).getByRole("button", { name: "Dismiss" }).click();
	await expect(toast(page, "The restore notice could not be dismissed.")).toBeVisible();
	await expect(banner(page)).toBeVisible();
});
