/**
 * A student shares one project with the instructors of one course (SPEC.md
 * section 5.2): the dialog asks which course only when there are several,
 * always warns that passwords do not belong in project files, a viewer
 * appears once an instructor reads, only that course's instructors can read,
 * Stop sharing, the 24-hour expiry and archiving end it, and the dialog
 * passes axe.
 */
import { randomUUID } from "node:crypto";
import {
	type Browser,
	type BrowserContext,
	expect,
	type Page,
	test,
} from "@playwright/test";
import {
	createProject,
	createSignedInUser,
	createStudent,
	expectNoViolations,
	query,
	seedFile,
	WEB_ORIGIN,
	workspacePath,
} from "./helpers";

async function openShare(page: Page, projectId: string) {
	await page.getByTestId(`project-menu-${projectId}`).click();
	await page.getByRole("menuitem", { name: "Share with my instructors…" }).click();
	const dialog = page.getByTestId("dialog-share-project");
	await expect(dialog).toBeVisible();
	return dialog;
}

/** A course of its own with the student, and the instructor when one is named. */
async function courseWith(
	studentId: string,
	instructorId: string | null = null,
): Promise<{ id: string; title: string }> {
	const tag = randomUUID().slice(0, 8);
	const title = `Share ${tag}`;
	const [course] = await query<{ id: string }>(
		`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
		 values ('e2e-share', $1, $2, 'E2E LMS') returning id`,
		[`share-${tag}`, title],
	);
	if (!course) throw new Error("could not create the course");
	await query(
		`insert into lti_memberships (context_id, user_id, role, last_launch_at)
		 values ($1, $2, 'student', now())`,
		[course.id, studentId],
	);
	if (instructorId) {
		await query(
			`insert into lti_memberships (context_id, user_id, role, last_launch_at)
			 values ($1, $2, 'instructor', now())`,
			[course.id, instructorId],
		);
	}
	return { id: course.id, title };
}

/** A signed-in instructor in a browser context of their own, named `name`. */
async function instructorNamed(
	browser: Browser,
	name: string,
): Promise<{ context: BrowserContext; userId: string }> {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	const user = await createSignedInUser(context, "student");
	await query("update users set display_name = $2 where id = $1", [user.userId, name]);
	return { context, userId: user.userId };
}

const WARNING =
	"will see every file, Git change and check output in this project, so passwords do not belong in project files.";

test("start, see a viewer after an instructor reads, then stop", async ({
	page,
	context,
	browser,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Share Me" });
	await seedFile(student.workspaceId, project.slug, "main.py", "print('hi')\n");
	const ivy = await instructorNamed(browser, "Ivy Instructor");
	try {
		const course = await courseWith(student.userId, ivy.userId);
		await page.goto(workspacePath(student.workspaceId, project.id));

		const dialog = await openShare(page, project.id);
		// One course: nothing to choose, and the dialog names it.
		await expect(dialog.getByTestId("share-course-picker")).toHaveCount(0);
		await expect(dialog.getByTestId("share-audience")).toHaveText(
			`The instructors of ${course.title}: Ivy Instructor.`,
		);
		await expect(dialog.getByTestId("share-terms")).toContainText("Never");
		await expect(dialog.getByTestId("share-warning")).toContainText(WARNING);
		await expect(dialog.getByTestId("share-time")).toHaveText(
			"24 hours, or until you stop it.",
		);
		await expect(dialog.getByTestId("share-stop")).toHaveCount(0);

		await dialog.getByTestId("share-start").click();
		await expect(dialog.getByTestId("share-stop")).toBeVisible();
		await expect(dialog.getByTestId("share-status")).toContainText("Sharing until");
		await expect(dialog.getByTestId("share-time")).toContainText("24 hours left");
		await expect(dialog.getByTestId("share-no-viewers")).toBeVisible();
		await expect(dialog.getByTestId("share-warning")).toContainText(WARNING);

		// The instructor reads the project through the course route.
		const read = await ivy.context.request.get(
			`/courses/${course.id}/shares/${project.id}/tree?path=`,
		);
		expect(read.status()).toBe(200);

		// The dialog polls, so the viewer shows up without reopening it.
		await expect(dialog.getByTestId("share-viewers")).toContainText(
			"Ivy Instructor, last looked",
			{ timeout: 30_000 },
		);

		await dialog.getByTestId("share-stop").click();
		await expect(dialog.getByTestId("share-start")).toBeVisible();
		await expect(dialog.getByTestId("share-status")).toHaveText("Sharing stopped.");
		await expect(dialog.getByTestId("share-viewers")).toHaveCount(0);
		const [row] = await query<{ ended_at: string | null }>(
			"select ended_at from project_shares where project_id = $1",
			[project.id],
		);
		expect(row?.ended_at).not.toBeNull();
		// Ending the share stops the next read.
		const after = await ivy.context.request.get(
			`/courses/${course.id}/shares/${project.id}/tree?path=`,
		);
		expect(after.status()).toBe(404);
	} finally {
		await ivy.context.close();
	}
});

test("with two courses the student picks one, and only its instructor sees the share", async ({
	page,
	context,
	browser,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Two Courses" });
	const chosen = await instructorNamed(browser, "Ivy Teacher");
	const other = await instructorNamed(browser, "Oscar Teacher");
	try {
		const picked = await courseWith(student.userId, chosen.userId);
		const notPicked = await courseWith(student.userId, other.userId);
		await page.goto(workspacePath(student.workspaceId, project.id));

		const dialog = await openShare(page, project.id);
		const picker = dialog.getByRole("group", { name: "Which course should see it" });
		await expect(picker.getByRole("radio")).toHaveCount(2);
		await expect(
			picker.getByRole("radio", { name: new RegExp(picked.title) }),
		).toBeVisible();
		await expect(picker).toContainText("Instructors: Oscar Teacher");
		await expect(dialog.getByTestId("share-warning")).toContainText(WARNING);

		// Nothing starts until a course is chosen.
		await dialog.getByTestId("share-start").click();
		await expect(dialog.getByTestId("share-course-error")).toHaveText(
			"Choose a course first.",
		);
		await picker.getByRole("radio", { name: new RegExp(picked.title) }).check();
		await expect(dialog.getByTestId("share-audience")).toHaveText(
			`The instructors of ${picked.title}: Ivy Teacher.`,
		);
		await dialog.getByTestId("share-start").click();
		await expect(dialog.getByTestId("share-stop")).toBeVisible();
		await expect(dialog.getByTestId("share-course-picker")).toHaveCount(0);
		await expect(dialog.getByTestId("share-audience")).toHaveText(
			`The instructors of ${picked.title}: Ivy Teacher.`,
		);

		// The chosen course's instructor sees it on the course page and can read it.
		const listed = await chosen.context.request.get(`/courses/${picked.id}/shares`);
		expect(listed.status()).toBe(200);
		expect(
			(await listed.json()).shares.map((one: { projectId: string }) => one.projectId),
		).toEqual([project.id]);
		const instructorPage = await chosen.context.newPage();
		await instructorPage.goto(`/course/${picked.id}/shares/${project.id}`);
		await expect(
			instructorPage.getByRole("heading", { level: 1, name: project.name }),
		).toBeVisible({ timeout: 15_000 });

		// The other course's instructor gets nothing, through either course.
		const otherList = await other.context.request.get(
			`/courses/${notPicked.id}/shares`,
		);
		expect((await otherList.json()).shares).toEqual([]);
		for (const courseId of [notPicked.id, picked.id]) {
			const read = await other.context.request.get(
				`/courses/${courseId}/shares/${project.id}/tree?path=`,
			);
			expect(read.status()).toBe(404);
		}
	} finally {
		await chosen.context.close();
		await other.context.close();
	}
});

test("a shared project has a Shared tag until the share ends", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await courseWith(student.userId);
	const project = await createProject(student.workspaceId, { name: "Tagged" });
	const other = await createProject(student.workspaceId, { name: "Private" });
	await page.goto(workspacePath(student.workspaceId, project.id));

	const dialog = await openShare(page, project.id);
	await dialog.getByTestId("share-start").click();
	await expect(dialog.getByTestId("share-stop")).toBeVisible();
	await dialog.getByRole("button", { name: "Close" }).first().click();

	await expect(page.getByTestId(`project-shared-${project.id}`)).toHaveText("Shared");
	await expect(page.getByTestId(`project-shared-${other.id}`)).toHaveCount(0);

	// 24 hours pass: the share is over and the tag goes with it.
	await query(
		"update project_shares set started_at = now() - interval '25 hours', ends_at = now() - interval '1 minute' where project_id = $1",
		[project.id],
	);
	await page.reload();
	await expect(page.getByTestId(`project-item-${project.id}`)).toBeVisible();
	await expect(page.getByTestId(`project-shared-${project.id}`)).toHaveCount(0);

	// Sharing again works once the expired share is closed.
	const again = await openShare(page, project.id);
	await expect(again.getByTestId("share-start")).toBeVisible();
	await again.getByTestId("share-start").click();
	await expect(again.getByTestId("share-stop")).toBeVisible();
});

test("archiving a shared project ends the share, and unarchiving does not restart it", async ({
	page,
	context,
	browser,
}) => {
	const student = await createStudent(context);
	const ivy = await instructorNamed(browser, "Ivy Viewer");
	const course = await courseWith(student.userId, ivy.userId);
	const project = await createProject(student.workspaceId, { name: "Finished" });
	const readTree = async () =>
		(
			await ivy.context.request.get(
				`/courses/${course.id}/shares/${project.id}/tree?path=`,
			)
		).status();
	const other = await createProject(student.workspaceId, { name: "Current" });
	await page.goto(workspacePath(student.workspaceId, other.id));

	const dialog = await openShare(page, project.id);
	await dialog.getByTestId("share-start").click();
	await expect(dialog.getByTestId("share-stop")).toBeVisible();
	await dialog.getByRole("button", { name: "Close" }).first().click();
	await expect(page.getByTestId(`project-shared-${project.id}`)).toHaveText("Shared");
	// The instructor has looked while it was shared.
	expect(await readTree()).toBe(200);

	await page.getByTestId(`project-menu-${project.id}`).click();
	await page.getByRole("menuitem", { name: "Archive" }).click();
	await page.getByTestId("dialog-confirm").click();
	await expect(page.getByTestId(`project-item-${project.id}`)).toHaveCount(0);

	await page.getByTestId("archived-projects").click();
	await page.getByTestId(`project-unarchive-${project.id}`).click();
	await expect
		.poll(async () => {
			const rows = await query<{ state: string }>(
				"select state from projects where id = $1",
				[project.id],
			);
			return rows[0]?.state;
		})
		.toBe("active");

	await page.goto(workspacePath(student.workspaceId, other.id));
	await expect(page.getByTestId(`project-item-${project.id}`)).toBeVisible();
	await expect(page.getByTestId(`project-shared-${project.id}`)).toHaveCount(0);
	// The viewer from before the archive gets nothing back.
	expect(await readTree()).toBe(404);
	const listed = await ivy.context.request.get(`/courses/${course.id}/shares`);
	expect((await listed.json()).shares).toEqual([]);
	const reopened = await openShare(page, project.id);
	await expect(reopened.getByTestId("share-start")).toBeVisible();
	await ivy.context.close();
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`the share dialog has no axe violations (${colorScheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme });
		const student = await createStudent(context);
		// Two courses, so the picker and its error are checked too.
		const first = await courseWith(student.userId);
		await courseWith(student.userId);
		const project = await createProject(student.workspaceId, { name: "Axe Me" });
		await page.goto(workspacePath(student.workspaceId, project.id));

		const dialog = await openShare(page, project.id);
		await expect(dialog.getByTestId("share-course-picker")).toBeVisible();
		await dialog.getByTestId("share-start").click();
		await expect(dialog.getByTestId("share-course-error")).toBeVisible();
		await expectNoViolations(page, "[data-testid=dialog-share-project]");

		await dialog.getByRole("radio", { name: new RegExp(first.title) }).check();
		await dialog.getByTestId("share-start").click();
		await expect(dialog.getByTestId("share-no-viewers")).toBeVisible();
		await expectNoViolations(page, "[data-testid=dialog-share-project]");
	});
}
