import { expect, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	expectNoViolations,
	query,
	workspacePath,
} from "./helpers";

/** The per-workspace project budget in apps/api/src/workspaces/project-budget.ts. */
const MAX_PROJECT_ROWS = 500;

const LIMIT_MESSAGE = `This workspace has reached its limit of ${MAX_PROJECT_ROWS} projects, counting archived and missing ones. Delete projects you no longer need, then try again.`;

/** `count` archived rows: they count toward the limit and keep the list short. */
async function seedArchived(workspaceId: string, count: number): Promise<void> {
	await query(
		`insert into projects (workspace_id, slug, name, path, source, state, archived_at)
		select $1, 'old-' || i, 'Old ' || i, '/home/student/projects/old-' || i,
			'discovered', 'archived', now()
		from generate_series(1, $2::int) as i`,
		[workspaceId, count],
	);
}

async function projectCount(workspaceId: string): Promise<number | undefined> {
	const [count] = await query<{ n: number }>(
		"select count(*)::int as n from projects where workspace_id = $1",
		[workspaceId],
	);
	return count?.n;
}

/**
 * A workspace holds at most a fixed number of projects, archived ones
 * included; creating one more says so in the dialog's error alert
 * (SPEC.md §7.6, §24.2, §28).
 */
test("creating a project at the limit shows the project limit alert", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await seedArchived(student.workspaceId, MAX_PROJECT_ROWS);
	await page.goto(workspacePath(student.workspaceId));
	await expect(page.getByTestId("empty-projects")).toBeVisible();

	await page.getByTestId("new-project").click();
	await page.getByRole("menuitem", { name: "New project" }).click();
	const dialog = page.getByTestId("dialog-create-project");
	await expect(dialog).toBeVisible();
	await page.getByTestId("field-name").fill("One Too Many");
	await page.getByTestId("dialog-confirm").click();

	const alert = dialog.getByRole("alert");
	await expect(alert).toContainText(LIMIT_MESSAGE);
	await expect(alert).toContainText("PROJECT_LIMIT");
	await expectNoViolations(page, '[data-testid="dialog-create-project"]');
	// Nothing was added.
	expect(await projectCount(student.workspaceId)).toBe(MAX_PROJECT_ROWS);
});

test("duplicating a project at the limit shows the alert in both themes", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await seedArchived(student.workspaceId, MAX_PROJECT_ROWS - 1);
	const project = await createProject(student.workspaceId, { name: "Original" });
	await page.goto(workspacePath(student.workspaceId, project.id));

	await page.getByTestId(`project-menu-${project.id}`).click();
	await page.getByRole("menuitem", { name: "Duplicate" }).click();
	const dialog = page.getByTestId("dialog-duplicate-project");
	await expect(dialog).toBeVisible();
	await page.getByTestId("field-name").fill("Original Copy");
	await page.getByTestId("dialog-confirm").click();

	const alert = dialog.getByRole("alert");
	await expect(alert).toContainText(LIMIT_MESSAGE);
	await expect(alert).toContainText("PROJECT_LIMIT");
	await expectNoViolations(page, '[data-testid="dialog-duplicate-project"]');
	await page.emulateMedia({ colorScheme: "dark" });
	await expectNoViolations(page, '[data-testid="dialog-duplicate-project"]');
	expect(await projectCount(student.workspaceId)).toBe(MAX_PROJECT_ROWS);
});
