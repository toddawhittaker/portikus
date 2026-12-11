import { type Browser, expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	expectNoViolations,
	query,
	workspacePath,
} from "./helpers";

/**
 * The pages a person lands on when they open an address that is not theirs, and
 * the project a workspace opens (SPEC.md §5.2, §7.2).
 */

const NOT_FOUND_TEXT = "This workspace doesn't exist or isn't available to you.";

async function instructorPage(browser: Browser): Promise<Page> {
	const context = await browser.newContext();
	const student = await createStudent(context);
	await query("update users set role = 'instructor' where id = $1", [student.userId]);
	return context.newPage();
}

async function expectAdministratorsOnly(page: Page): Promise<void> {
	await expect(page).toHaveURL(/\/for-administrators$/, { timeout: 15_000 });
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"This page is for administrators",
	);
	// The page replaced what was open, so focus starts at its heading (WCAG 2.4.3).
	await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
	await expect(page.getByTestId("open-my-workspace")).toHaveText("Open my workspace");
	// Nothing to sign out of, and nothing about groups: the account has access.
	await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
	await expect(page.getByTestId("page-administrators-only")).not.toContainText(
		"groups",
	);
}

for (const path of ["/admin", "/admin/users"]) {
	test(`a student opening ${path} is told the page is for administrators`, async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await page.goto(path);
		await expectAdministratorsOnly(page);
		await page.getByTestId("open-my-workspace").click();
		await expect(page).toHaveURL(new RegExp(`/workspaces/${student.workspaceId}`), {
			timeout: 15_000,
		});
	});

	test(`an instructor opening ${path} is told the page is for administrators`, async ({
		browser,
	}) => {
		const page = await instructorPage(browser);
		await page.goto(path);
		await expectAdministratorsOnly(page);
		await page.getByTestId("open-my-workspace").click();
		await expect(page).toHaveURL(/\/workspaces\//, { timeout: 15_000 });
		await page.context().close();
	});
}

test("another student's workspace and an unknown one give the same not-found page", async ({
	page,
	context,
	browser,
}) => {
	const mine = await createStudent(context);
	const otherContext = await browser.newContext();
	const other = await createStudent(otherContext);
	await otherContext.close();

	const seen: string[] = [];
	for (const id of [other.workspaceId, crypto.randomUUID()]) {
		await page.goto(workspacePath(id));
		const view = page.getByTestId("page-workspace-not-found");
		await expect(view).toBeVisible({ timeout: 15_000 });
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			"Workspace not found",
		);
		// It replaced the workspace shell, so focus must not fall to the body (WCAG 2.4.3).
		await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
		await expect(view).toContainText(NOT_FOUND_TEXT);
		seen.push(((await view.textContent()) ?? "").trim());
		// It stopped retrying: no connecting screen comes back.
		await expect(page.getByTestId("app-header")).toHaveCount(0);
	}
	expect(seen[0]).toBe(seen[1]);
	expect(seen[0]).not.toContain("not your workspace");

	await page.getByTestId("open-my-workspace").click();
	await expect(page).toHaveURL(new RegExp(`/workspaces/${mine.workspaceId}`), {
		timeout: 15_000,
	});
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`the new pages pass axe in ${colorScheme}`, async ({ page, context }) => {
		await page.emulateMedia({ colorScheme });
		await createStudent(context);

		await page.goto("/for-administrators");
		await expect(page.getByTestId("page-administrators-only")).toBeVisible();
		await expectNoViolations(page);
		await page.screenshot({ path: `/tmp/epic94-t3/administrators-${colorScheme}.png` });

		await page.goto(workspacePath(crypto.randomUUID()));
		await expect(page.getByTestId("page-workspace-not-found")).toBeVisible({
			timeout: 15_000,
		});
		await expectNoViolations(page);
		await page.screenshot({ path: `/tmp/epic94-t3/not-found-${colorScheme}.png` });
	});
}

test("the workspace opens the project last opened in this browser", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const first = await createProject(student.workspaceId, { name: "Alpha project" });
	const second = await createProject(student.workspaceId, { name: "Bravo project" });

	// Nothing remembered yet: the first project, as before.
	await page.goto(workspacePath(student.workspaceId));
	await expect(page).toHaveURL(new RegExp(`/projects/${first.id}`), {
		timeout: 15_000,
	});

	await page.goto(workspacePath(student.workspaceId, second.id));
	await expect(page.getByTestId("work-tabs")).toBeVisible({ timeout: 15_000 });

	await page.goto(workspacePath(student.workspaceId));
	await expect(page).toHaveURL(new RegExp(`/projects/${second.id}`), {
		timeout: 15_000,
	});
});
