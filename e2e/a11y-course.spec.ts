/**
 * Automated accessibility checks (SPEC.md section 25.8) on the Course page
 * and both LTI fallback pages (ADR 0025).
 */
import {
	type BrowserContext,
	expect,
	type Locator,
	type Page,
	test,
} from "@playwright/test";
import { join, newCourse } from "./course-profile-helpers";
import {
	createProject,
	createSignedInUser,
	createStudent,
	expectNoViolations,
	expectReflowAt320,
	loginAs,
	query,
	toast,
	WEB_ORIGIN,
} from "./helpers";
import { launchAs, ltiUsers, openCourseTab, startLaunch } from "./lti-helpers";

/** One day of Claude Code use for Tom, so the usage tables have a row. */
async function seedTomUsage() {
	const [tomUser] = await ltiUsers("tom");
	await query(
		`insert into agent_usage_days
		   (user_id, boot_id, day, agent, model, sessions, input_tokens, output_tokens,
		    cache_read_tokens, cache_write_tokens, cost_usd, lines_added, lines_removed)
		 values ($1, gen_random_uuid(), current_date, 'claude', 'opus', 2, 1200, 3400, 5600, 780, 4.5, 90, 12)`,
		[tomUser?.id],
	);
}

for (const colorScheme of ["light", "dark"] as const) {
	test(`the Course page has no automatic accessibility violations (${colorScheme})`, async ({
		browser,
	}) => {
		const samContext = await browser.newContext({ baseURL: WEB_ORIGIN });
		await launchAs(await samContext.newPage(), { person: "sam", course: "cs240" });
		await samContext.close();

		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const page = await context.newPage();
			await launchAs(page, { person: "tom", course: "cs240" });
			const course = await openCourseTab(page);
			const table = course.getByTestId("course-members");
			await expect(table).toBeVisible();
			// The admin page's table and compact frame (SPEC.md section 20.1).
			await expect(table).toContainClass("pk-table pk-table--page");
			await expect(course.getByTestId("page-course")).toHaveAttribute(
				"data-density",
				"compact",
			);
			await expect(course.getByTestId("intro-course")).toContainText(
				"Remove takes a student out of the course until you lift the removal.",
			);
			// The intro explains Remove, so its column has no toggletip of its own.
			await expect(course.getByRole("button", { name: "About Remove" })).toHaveCount(0);
			await expectNoViolations(course);

			// The roster status after a sync, and the usage tables with rows.
			await course.getByRole("button", { name: "Sync roster" }).click();
			await expect(course.getByTestId("roster-sync")).toContainText("Roster synced:");
			await seedTomUsage();
			await course.reload();
			await expect(course.getByTestId("agent-usage-users")).toBeVisible();
			await expect(course.getByTestId("agent-usage-daily")).toBeVisible();
			await expect(course.getByTestId("roster-status")).toBeVisible();
			await expectNoViolations(course);
		} finally {
			await context.close();
		}
	});
}

/** A long display name with one long unbroken word, the worst case for a narrow table. */
const LONG_NAME =
	"Samantha Wolfeschlegelsteinhausenbergerdorffwelchevoralternwaren Student";
const LONG_NAME_ID = "00000000-0000-4000-8000-00000000c0de";

/** Whether an element sits wholly inside the members table's clipping wrap. */
async function insideTableWrap(target: Locator) {
	return target.evaluate((el) => {
		const wrap = el.closest(".pk-table-wrap") as HTMLElement;
		const box = el.getBoundingClientRect();
		const clip = wrap.getBoundingClientRect();
		return box.left >= clip.left - 0.5 && box.right <= clip.right + 0.5;
	});
}

/** How far the page and the members table run past their boxes, in CSS pixels. */
async function sidewaysOverflow(course: Page) {
	return course.getByTestId("course-members").evaluate((table) => {
		const wrap = table.parentElement as HTMLElement;
		const main = table.closest("main") as HTMLElement;
		const root = document.documentElement;
		return {
			table: Math.max(
				0,
				Math.ceil(
					table.getBoundingClientRect().right - wrap.getBoundingClientRect().right,
				),
			),
			main: main.scrollWidth - main.clientWidth,
			page: root.scrollWidth - root.clientWidth,
		};
	});
}

for (const colorScheme of ["light", "dark"] as const) {
	test(`the Course page fits a narrow window without scrolling sideways (${colorScheme})`, async ({
		browser,
	}) => {
		const context = await browser.newContext({
			baseURL: WEB_ORIGIN,
			colorScheme,
			viewport: { width: 768, height: 900 },
		});
		// A student with a long name joins the real roster in this context only;
		// renaming a seeded person would race the other LTI specs.
		await context.route(/\/courses\/[^/]+\/members$/, async (route) => {
			const response = await route.fetch();
			const body = (await response.json()) as { members: unknown[] };
			body.members.push({
				status: "active",
				userId: LONG_NAME_ID,
				displayName: LONG_NAME,
				role: "student",
				lastLaunchAt: new Date().toISOString(),
				workspaceState: "stopped",
			});
			await route.fulfill({ response, json: body });
		});
		// They share a project, so their actions cell holds a link and the menu holding Remove.
		await context.route(/\/courses\/[^/]+\/shares$/, async (route) => {
			const now = Date.now();
			await route.fulfill({
				json: {
					shares: [
						{
							projectId: "00000000-0000-4000-8000-0000000005ae",
							projectName: "todo-app",
							userId: LONG_NAME_ID,
							displayName: LONG_NAME,
							startedAt: new Date(now).toISOString(),
							endsAt: new Date(now + 8 * 60 * 60 * 1000).toISOString(),
							workspaceState: "stopped",
						},
					],
				},
			});
		});
		try {
			const page = await context.newPage();
			await launchAs(page, { person: "tom", course: "cs240" });
			const course = await openCourseTab(page);
			await seedTomUsage();
			await course.reload();
			await expect(course.getByTestId("agent-usage-users")).toBeVisible();
			const table = course.getByTestId("course-members");
			await expect(table).toBeVisible();
			const samRow = table.getByRole("row", { name: new RegExp(LONG_NAME) });

			// At 768 px every column still fits; the long name wraps instead.
			expect(await sidewaysOverflow(course)).toEqual({ table: 0, main: 0, page: 0 });
			for (const name of ["Name", "Role", "Last launch", "Workspace"]) {
				await expect(table.getByRole("columnheader", { name })).toBeVisible();
			}
			await expect(
				samRow.getByRole("button", { name: `Actions for ${LONG_NAME}` }),
			).toBeVisible();
			await expectNoViolations(course);

			// Narrower, Role and Last launch fold under the name rather than scroll.
			await course.setViewportSize({ width: 480, height: 900 });
			await expect(table.getByRole("columnheader", { name: "Role" })).toBeHidden();
			await expect(
				table.getByRole("columnheader", { name: "Last launch" }),
			).toBeHidden();
			expect(await sidewaysOverflow(course)).toEqual({ table: 0, main: 0, page: 0 });
			// The row header is named by the name alone, so the other cells are not
			// announced with the folded role and launch as well.
			const samName = samRow.getByRole("rowheader", { name: LONG_NAME, exact: true });
			await expect(samName).toContainText("Student");
			await expect(samName).toContainText("Last launch");
			await expect(samName.locator("time")).toBeVisible();
			await expect(
				samRow.getByRole("button", { name: `Actions for ${LONG_NAME}` }),
			).toBeVisible();
			await expectNoViolations(course);

			// At 320 px (400% zoom of a 1280 px window) nothing scrolls sideways either.
			await course.setViewportSize({ width: 320, height: 900 });
			expect(await sidewaysOverflow(course)).toEqual({ table: 0, main: 0, page: 0 });
			// The usage rows stack into labelled figures, so even their box never scrolls sideways.
			const usageWrap = course.getByTestId("agent-usage-users").locator("..");
			expect(await usageWrap.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
				false,
			);
			await expect(samName.locator("time")).toBeVisible();
			// Taller rows push it down the scrolling <main>, never off to the side.
			const remove = samRow.getByRole("button", { name: `Actions for ${LONG_NAME}` });
			await remove.scrollIntoViewIfNeeded();
			await expect(remove).toBeInViewport({ ratio: 1 });
			// The shared project link and the actions menu wrap in the cell, neither clipped.
			const shared = samRow.getByRole("link", { name: /Shared project/ });
			await shared.scrollIntoViewIfNeeded();
			await expect(shared).toBeInViewport({ ratio: 1 });
			expect(await insideTableWrap(shared)).toBe(true);
			expect(await insideTableWrap(remove)).toBe(true);
			await expectNoViolations(course);
		} finally {
			await context.close();
		}
	});
}

test("the open-in-a-new-tab page has no automatic accessibility violations", async ({
	page,
}) => {
	const inFrame = page.waitForResponse((r) =>
		r.url().startsWith(`${WEB_ORIGIN}/lti/login`),
	);
	await startLaunch(page, { person: "sam", frame: true });
	const response = await inFrame;
	const frame = response.frame();
	await expect(
		page
			.frameLocator('iframe[title="Portikus"]')
			.getByRole("button", { name: "Open Portikus in a new tab" }),
	).toBeVisible();
	// Check the fallback page on its own, as a top-level document would be.
	const html = await frame.content();
	const standalone = await page.context().newPage();
	await standalone.setContent(html);
	await expectNoViolations(standalone);
	await standalone.close();
});

test("the could-not-finish page has no automatic accessibility violations", async ({
	page,
}) => {
	await page.setContent(
		`<form method="post" action="${WEB_ORIGIN}/lti/launch">
		   <input type="hidden" name="id_token" value="not.a.token">
		   <input type="hidden" name="state" value="made-up-state">
		   <button type="submit">Post</button>
		 </form>`,
	);
	await page.getByRole("button", { name: "Post" }).click();
	await expect(page.getByText("Portikus could not finish opening here.")).toBeVisible();
	await expectNoViolations(page);
});

for (const colorScheme of ["light", "dark"] as const) {
	test(`the course profile control has no automatic accessibility violations and works from the keyboard (${colorScheme})`, async ({
		browser,
	}) => {
		const course = await newCourse("agentic");
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const teacher = await createSignedInUser(context, "student");
			await join(course.id, teacher.userId, "instructor");
			const page = await context.newPage();
			await page.goto(`/course/${course.id}`);
			const section = page.getByRole("region", { name: "Student interface" });
			const agentic = section.getByRole("radio", { name: "Agentic" });
			const traditional = section.getByRole("radio", { name: "Traditional" });
			await expect(agentic).toBeChecked({ timeout: 15_000 });
			// The choices are one group, and each is described by its sentence.
			await expect(
				section.getByRole("group", { name: "Interface for students in this course" }),
			).toBeVisible();
			await expect(agentic).toHaveAccessibleDescription(/whole interface/);
			await expect(traditional).toHaveAccessibleDescription(
				/Hides the Claude Code and Codex launchers/,
			);
			await expectNoViolations(page);

			// Arrow keys move the choice, as in any radio group, and it saves.
			await agentic.focus();
			await page.keyboard.press("ArrowDown");
			await expect(toast(page, "Traditional saved")).toBeVisible();
			await expect(traditional).toBeChecked();
			await expect(traditional).toBeFocused();
			await expectNoViolations(page);
		} finally {
			await context.close();
		}
	});

	test(`the Courses group on the Sign-in tab has no automatic accessibility violations (${colorScheme})`, async ({
		browser,
	}) => {
		// The tag keeps the light and dark runs from sharing a title.
		const long = `${crypto.randomUUID().slice(0, 6)} Introduction to Computational Thinking and Programming Wolfeschlegelsteinhausenbergerdorff`;
		await newCourse("traditional", long);
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const page = await context.newPage();
			await loginAs(page, "carol");
			await page.goto("/admin/signin");
			const group = page.getByRole("region", { name: "Courses" });
			const choice = group.getByRole("combobox", { name: `Profile for ${long}` });
			await expect(choice).toContainText("Traditional", { timeout: 15_000 });
			await expect(group).toContainText("Traditional hides the Claude Code and Codex");
			await expect(group).toContainText("never blocks anything");
			await expectNoViolations(page);

			// The open list is scanned on its own: Radix hides the page behind it.
			await choice.click();
			await expect(page.getByRole("option", { name: "Agentic" })).toBeVisible();
			await expectNoViolations(page, '[role="listbox"]');
			await page.getByRole("option", { name: "Agentic" }).click();
			await expect(toast(page, `${long} is now Agentic`)).toBeVisible();
			await expect(choice).toContainText("Agentic");

			// A long title wraps; nothing scrolls sideways at 320 px.
			await expectReflowAt320(page);
			await expect(
				group.getByTestId("courses-row").filter({ hasText: long }),
			).toBeVisible();
			await expectNoViolations(page);
		} finally {
			await context.close();
		}
	});

	test(`the code help languages on the Settings tab have no automatic accessibility violations (${colorScheme})`, async ({
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const page = await context.newPage();
			await loginAs(page, "carol");
			await page.goto("/admin/settings");
			const card = page.getByRole("region", { name: "Code help" });
			const box = card.getByRole("checkbox", { name: "Python" });
			await expect(box).toBeEnabled({ timeout: 15_000 });
			await expect(box).toHaveAccessibleDescription(/About 185 MiB per student\./);
			await expect(
				card.getByRole("checkbox", { name: "Java", exact: true }),
			).toHaveAttribute("aria-disabled", "true");
			await expectNoViolations(page, '[aria-labelledby="code-help-title"]');
		} finally {
			await context.close();
		}
	});
}

test("the course profile control fits a 320 px window without scrolling sideways", async ({
	browser,
}) => {
	const course = await newCourse("agentic");
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const teacher = await createSignedInUser(context, "student");
		await join(course.id, teacher.userId, "instructor");
		const page = await context.newPage();
		await page.goto(`/course/${course.id}`);
		await expect(
			page
				.getByRole("region", { name: "Student interface" })
				.getByRole("radio", { name: "Traditional" }),
		).toBeVisible({ timeout: 15_000 });
		await expectReflowAt320(page);
		await expectNoViolations(page);
	} finally {
		await context.close();
	}
});

/** A course made in the database, taught by a new instructor in `context`, with one removed student. */
async function closableCourse(context: BrowserContext) {
	const course = await newCourse("agentic");
	const teacher = await createSignedInUser(context, "student");
	// An instructor account: a student account whose courses are all closed is held at the post-course page.
	await query("update users set role = 'instructor' where id = $1", [teacher.userId]);
	await join(course.id, teacher.userId, "instructor");
	const [removed] = await query<{ id: string }>(
		`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
		 values ('e2e-close', $1, $2, 'Remy Removed', 'student') returning id`,
		[`close-${course.id}`, `close-${course.id}@example.edu`],
	);
	if (!removed) throw new Error("could not create the removed student");
	await query(
		`insert into lti_membership_removals (context_id, user_id, removed_by)
		 values ($1, $2, $3)`,
		[course.id, removed.id, teacher.userId],
	);
	return course;
}

for (const colorScheme of ["dark", "light"] as const) {
	test(`closing a course, its badge, and lifting a removal have no automatic accessibility violations (${colorScheme})`, async ({
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const course = await closableCourse(context);
			const page = await context.newPage();
			await page.goto(`/course/${course.id}`);
			const removedRow = page
				.getByTestId("course-members")
				.getByRole("row", { name: /Remy Removed/ });
			await expect(removedRow.getByTestId("course-member-removed")).toBeVisible({
				timeout: 15_000,
			});
			await expectNoViolations(page);

			// The lift dialog, scanned on its own: Radix hides the page behind it.
			await removedRow
				.getByRole("button", { name: "Actions for Remy Removed" })
				.click();
			await page.getByRole("menuitem", { name: "Lift removal" }).click();
			await expect(page.getByTestId("dialog-lift-removal")).toBeVisible();
			await expectNoViolations(page, '[data-testid="dialog-lift-removal"]');
			await page.keyboard.press("Escape");
			await expect(
				removedRow.getByRole("button", { name: "Actions for Remy Removed" }),
			).toBeFocused();

			await page.getByRole("button", { name: "Close course" }).click();
			const close = page.getByTestId("dialog-close-course");
			await expect(close).toBeVisible();
			await expectNoViolations(page, '[data-testid="dialog-close-course"]');
			await close.getByRole("button", { name: "Close course" }).click();
			await expect(page.getByTestId("course-closed-badge")).toHaveText("Closed");
			await expectNoViolations(page);
			await expectReflowAt320(page);

			await page.setViewportSize({ width: 1280, height: 800 });
			await page.getByRole("button", { name: "Reopen course" }).click();
			const reopen = page.getByTestId("dialog-reopen-course");
			await expect(reopen).toBeVisible();
			await expectNoViolations(page, '[data-testid="dialog-reopen-course"]');
			await reopen.getByRole("button", { name: "Reopen course" }).click();
			await expect(page.getByTestId("course-closed-badge")).toHaveCount(0);
		} finally {
			await context.close();
		}
	});

	test(`the post-course page has no automatic accessibility violations (${colorScheme})`, async ({
		browser,
	}) => {
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const student = await createStudent(context);
			const course = await newCourse("agentic");
			await join(course.id, student.userId, "student");
			await query("update lti_contexts set closed_at = now() where id = $1", [
				course.id,
			]);
			await createProject(student.workspaceId, { name: "Final Project" });
			await createProject(student.workspaceId, {
				name: "Wolfeschlegelsteinhausenbergerdorffwelchevoralternwaren",
			});

			const page = await context.newPage();
			await page.goto("/");
			await expect(page).toHaveURL(/\/course-closed$/, { timeout: 15_000 });
			await expect(
				page.getByRole("button", { name: "Download Final Project" }),
			).toBeVisible();
			await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
			await expectNoViolations(page);
			await expectReflowAt320(page);
		} finally {
			await context.close();
		}
	});

	test(`the closed status and removed students on the Sign-in tab have no automatic accessibility violations (${colorScheme})`, async ({
		browser,
	}) => {
		const helper = await browser.newContext({ baseURL: WEB_ORIGIN });
		const course = await closableCourse(helper);
		await helper.close();
		await query("update lti_contexts set closed_at = now() where id = $1", [course.id]);
		const context = await browser.newContext({ baseURL: WEB_ORIGIN, colorScheme });
		try {
			const page = await context.newPage();
			await loginAs(page, "carol");
			await page.goto("/admin/signin");
			const row = page
				.getByRole("region", { name: "Courses" })
				.getByTestId("courses-row")
				.filter({ hasText: course.title });
			await expect(row.getByTestId("courses-row-closed")).toBeVisible({
				timeout: 15_000,
			});
			await row.getByText("Removed students").click();
			await expect(row.getByText("Remy Removed", { exact: true })).toBeVisible();
			await expectNoViolations(page, '[data-testid="admin-signin-courses"]');

			await row.getByRole("button", { name: "Lift removal of Remy Removed" }).click();
			await expect(page.getByTestId("dialog-lift-removal")).toBeVisible();
			await expectNoViolations(page, '[data-testid="dialog-lift-removal"]');
			await page.keyboard.press("Escape");

			await row.getByRole("button", { name: `Reopen ${course.title}` }).click();
			await expect(page.getByTestId("dialog-reopen-course")).toBeVisible();
			await expectNoViolations(page, '[data-testid="dialog-reopen-course"]');
		} finally {
			await context.close();
		}
	});
}
