import { expect, type Page, test } from "@playwright/test";
import { join, newCourse } from "./course-profile-helpers";
import {
	addAuthenticatorApp,
	createLocalPasswordAdmin,
	createProject,
	createStudent,
	expectNoViolations,
	expectReflowAt320,
	gotoAdmin,
	lapseStepUp,
	lockSharedState,
	openAdmin,
	proveStepUp,
	query,
	SETTINGS_ROW_LOCK,
	stepUpDialog,
	studentIn,
	toast,
	WEB_ORIGIN,
} from "./helpers";

// e2e cannot import @portikus/contracts; this is its COURSE_CLOSED_PATH,
// the path the warning email links to.
const COURSE_CLOSED_PATH = "/course-closed";

/**
 * Student data retention on the admin pages (SPEC.md section 25.10, #2474):
 * the retention period on Settings, saved behind step-up (section 5.3), the
 * count of due students email could not warn, a student's retention hold on
 * Users, and the warning email's link opening the download-only view. The
 * period is one settings row, so these run one after another under the
 * settings lock.
 */
test.describe.configure({ mode: "serial", timeout: 90_000 });

let release: (() => Promise<void>) | undefined;

async function months(): Promise<number | undefined> {
	const [row] = await query<{ months: number }>(
		"select student_retention_months as months from settings where id = 1",
	);
	return row?.months;
}

test.beforeAll(async () => {
	// The wait for other workers' settings tests counts against this hook.
	test.setTimeout(600_000);
	release = await lockSharedState(SETTINGS_ROW_LOCK);
});

test.beforeEach(async () => {
	await query("update settings set student_retention_months = 24 where id = 1");
});

test.afterAll(async () => {
	await query("update settings set student_retention_months = 24 where id = 1");
	await release?.();
});

/** A Dex local-password administrator with an authenticator, so step-up asks. */
async function localAdmin(page: Page) {
	const userId = await createLocalPasswordAdmin(page.context(), {
		prefix: "retention",
		displayName: "Retention Admin",
		mustChange: false,
	});
	await gotoAdmin(page);
	const app = await addAuthenticatorApp(page);
	return { userId, app };
}

async function openSettings(page: Page) {
	await page.goto("/admin/settings");
	await expect(page.getByTestId("settings-studentRetentionMonths")).not.toHaveValue(
		"",
		{
			timeout: 15_000,
		},
	);
	await expect(page.getByTestId("notify-loading")).toHaveCount(0);
}

/**
 * A student whose only course closed three years ago and who was never
 * warned: due, and counted as not warned. Returns the user id.
 */
async function dueStudent(page: Page): Promise<string> {
	const context = await page.context().browser()?.newContext();
	if (!context) throw new Error("no browser");
	const student = await createStudent(context);
	await context.close();
	const course = await newCourse("agentic");
	await join(course.id, student.userId, "student");
	await query(
		"update lti_contexts set closed_at = now() - interval '3 years' where id = $1",
		[course.id],
	);
	return student.userId;
}

test("changing the retention period asks for the second factor, then saves and is audited", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { userId, app } = await localAdmin(page);
	await lapseStepUp(userId);
	await openSettings(page);
	const card = page.getByRole("region", { name: "Student data" });
	await expect(card).toContainText("emailed 30 days ahead");
	const box = card.getByRole("textbox", { name: /Keep student data for/ });
	await expect(box).toHaveValue("24");

	// Keyboard only: type, then Enter submits the section's form.
	await box.focus();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.type("5");
	await expect(page.getByTestId("settings-retention-state")).toHaveText(
		"1 unsaved change",
	);
	await expect(card).toContainText("Not saved. Was 24 months.");
	await page.keyboard.press("Enter");

	await expect(stepUpDialog(page)).toBeVisible();
	expect(await months()).toBe(24);
	await proveStepUp(page, app);
	await expect(page.getByTestId("settings-retention-state")).toHaveText("Saved.");
	expect(await months()).toBe(5);
	const [audit] = await query<{ metadata: unknown }>(
		`select metadata from audit_events
		  where action = 'settings.student_retention_updated' and actor = $1
		  order by id desc limit 1`,
		[`user:${userId}`],
	);
	expect(audit?.metadata).toMatchObject({ from: 24, to: 5 });

	await page.reload();
	await expect(page.getByTestId("settings-studentRetentionMonths")).toHaveValue("5", {
		timeout: 15_000,
	});
});

test("a period outside 1 to 120 months is refused under the box and nothing is saved", async ({
	page,
}) => {
	await openAdmin(page);
	await openSettings(page);
	const card = page.getByRole("region", { name: "Student data" });
	const box = page.getByTestId("settings-studentRetentionMonths");
	for (const value of ["0", "121", "1.5"]) {
		await box.fill(value);
		await card.getByRole("button", { name: "Save student data" }).click();
		await expect(box).toBeFocused();
		await expect(box).toHaveAttribute("aria-invalid", "true");
		await expect(page.locator("#settings-studentRetentionMonths-err")).toHaveText(
			"Enter a whole number of months from 1 to 120.",
		);
	}
	await expect(page.getByTestId("settings-retention-state")).toContainText(
		"fix Keep student data for",
	);
	expect(await months()).toBe(24);
	await card.getByRole("button", { name: "Discard changes" }).click();
	await expect(box).toHaveValue("24");
});

test("due students email could not warn are counted, with a link to the email settings", async ({
	page,
}) => {
	const student = await dueStudent(page);
	try {
		await openAdmin(page);
		await openSettings(page);
		const notice = page.getByTestId("settings-retention-unwarned");
		await expect(notice).toContainText(
			/\d+ students? (is|are) due for deletion but cannot be warned until email works/,
		);
		await notice.getByRole("link", { name: "Email and alerts" }).click();
		await expect(page).toHaveURL(/#settings-mail$/);
		await expect(
			page.getByRole("heading", { name: "Email and alerts" }),
		).toBeInViewport();
	} finally {
		await query("update users set retention_hold = true where id = $1", [student]);
	}
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`the Student data section, with the notice and a refused value, has no violations and reflows at 320px (${colorScheme})`, async ({
		page,
	}) => {
		const student = await dueStudent(page);
		try {
			await page.emulateMedia({ colorScheme });
			await openAdmin(page);
			await openSettings(page);
			await expect(page.getByTestId("settings-retention-unwarned")).toBeVisible();
			await page.getByTestId("settings-studentRetentionMonths").fill("0");
			await page.getByRole("button", { name: "Save student data" }).click();
			await expect(page.locator("#settings-studentRetentionMonths-err")).toBeVisible();
			await expectNoViolations(page, "[data-testid=settings-retention]");
			await expectReflowAt320(page);
			await expectNoViolations(page, "[data-testid=settings-retention]");
		} finally {
			await query("update users set retention_hold = true where id = $1", [student]);
		}
	});
}

async function holdOf(userId: string): Promise<boolean | undefined> {
	const [row] = await query<{ hold: boolean }>(
		"select retention_hold as hold from users where id = $1",
		[userId],
	);
	return row?.hold;
}

test("an administrator holds a student's data from the row menu, the row shows it, and releases it by keyboard", async ({
	browser,
	page,
}) => {
	const student = await studentIn(browser, "Retention Hold");
	await openAdmin(page);
	await page.getByTestId("admin-filter-text").fill(student.name);
	const tag = page.getByTestId(`account-hold-${student.userId}`);
	const trigger = page.getByRole("button", { name: `Actions for ${student.name}` });
	await expect(trigger).toBeVisible({ timeout: 15_000 });
	await expect(tag).toHaveCount(0);

	await trigger.click();
	await page.getByRole("menuitem", { name: "Hold student data" }).click();
	await expect(toast(page, `${student.name}'s data is held`)).toBeVisible();
	await expect(tag).toHaveText("Data held");
	expect(await holdOf(student.userId)).toBe(true);
	const [audit] = await query<{ target: string }>(
		`select target from audit_events
		  where action = 'user.retention_hold_updated' and target = $1
		  order by id desc limit 1`,
		[student.userId],
	);
	expect(audit?.target).toBe(student.userId);

	// Still shown after a reload: it is the saved state, not the toast.
	await page.reload();
	await page.getByTestId("admin-filter-text").fill(student.name);
	await expect(tag).toHaveText("Data held", { timeout: 15_000 });

	await trigger.focus();
	await page.keyboard.press("Enter");
	const releaseItem = page.getByRole("menuitem", { name: "Release data hold" });
	await expect(releaseItem).toBeVisible();
	await expectNoViolations(page, "[role=menu]");
	while (!(await releaseItem.evaluate((item) => item === document.activeElement))) {
		await page.keyboard.press("ArrowDown");
	}
	await page.keyboard.press("Enter");
	await expect(
		toast(page, `Released the hold on ${student.name}'s data`),
	).toBeVisible();
	await expect(tag).toHaveCount(0);
	expect(await holdOf(student.userId)).toBe(false);
	await expect(trigger).toBeFocused();
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`a held row has no violations and reflows at 320px (${colorScheme})`, async ({
		browser,
		page,
	}) => {
		const student = await studentIn(browser, "Retention Tag");
		await query("update users set retention_hold = true where id = $1", [
			student.userId,
		]);
		await page.emulateMedia({ colorScheme });
		await openAdmin(page);
		await page.getByTestId("admin-filter-text").fill(student.name);
		await expect(page.getByTestId(`account-hold-${student.userId}`)).toBeVisible({
			timeout: 15_000,
		});
		await expectNoViolations(page, "[data-testid=admin-accounts]");
		await expectReflowAt320(page);
	});
}

test("the warning email's link opens the download-only view for the emailed student", async ({
	browser,
}) => {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const student = await createStudent(context);
		const course = await newCourse("agentic");
		await join(course.id, student.userId, "student");
		await query(
			"update lti_contexts set closed_at = now() - interval '2 years' where id = $1",
			[course.id],
		);
		await createProject(student.workspaceId, { name: "Final Project" });
		const page = await context.newPage();
		// The email's link: PUBLIC_URL followed by COURSE_CLOSED_PATH (apps/worker).
		await page.goto(`${WEB_ORIGIN}${COURSE_CLOSED_PATH}`);
		await expect(page).toHaveURL(/\/course-closed$/);
		await expect(
			page.getByRole("heading", { level: 1, name: "Your course has ended" }),
		).toBeVisible({ timeout: 15_000 });
		await expect(
			page.getByRole("button", { name: "Download Final Project" }),
		).toBeVisible();
		await expect(page.getByTestId("app-header")).toHaveCount(0);
		// Hold the account so a later retention run never picks it.
		await query("update users set retention_hold = true where id = $1", [
			student.userId,
		]);
	} finally {
		await context.close();
	}
});
