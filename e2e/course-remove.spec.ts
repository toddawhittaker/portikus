/**
 * An instructor removes a member from the Course page; the member stays
 * removed through later launches until the removal is lifted (SPEC.md
 * section 5.2). Rex and Una in CS 350 belong to this spec alone.
 */
import { expect, test } from "@playwright/test";
import {
	createSignedInUser,
	query,
	settledAxe,
	WCAG_TAGS,
	WEB_ORIGIN,
} from "./helpers";
import { launchAs, openCourseTab } from "./lti-helpers";

test("a removed student stays removed through a launch until the instructor lifts it", async ({
	browser,
}) => {
	const unaContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	const rexContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const una = await unaContext.newPage();
		await launchAs(una, { person: "una", course: "cs350" });

		const rex = await rexContext.newPage();
		await launchAs(rex, { person: "rex", course: "cs350" });
		const course = await openCourseTab(rex);
		const table = course.getByTestId("course-members");
		const unaRow = table.getByRole("row", { name: /Una Unenrolled/ });
		await expect(unaRow).toBeVisible();
		// Rex cannot remove himself: his row has no actions menu to hold Remove.
		await expect(
			table.getByRole("button", { name: "Actions for Rex Remover" }),
		).toHaveCount(0);

		await unaRow.getByRole("button", { name: "Actions for Una Unenrolled" }).click();
		await course
			.getByRole("menu", { name: "Actions for Una Unenrolled" })
			.getByRole("menuitem", { name: "Remove from course" })
			.click();
		const dialog = course.getByTestId("dialog-remove-member");
		await expect(dialog).toContainText(
			"Remove Una Unenrolled from CS 350 Software Engineering?",
		);
		await expect(dialog).toContainText(
			"They stay removed, even if they open Portikus from the course again, until you lift the removal.",
		);
		const axe = await (await settledAxe(course))
			.withTags(WCAG_TAGS)
			.include('[data-testid="dialog-remove-member"]')
			.analyze();
		expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

		await dialog.getByRole("button", { name: "Remove from course" }).click();
		await expect(dialog).toBeHidden();
		await expect(unaRow.getByTestId("course-member-removed")).toContainText("Removed");
		await expect(course.getByTestId("course-removed")).toHaveText(
			"Removed Una Unenrolled from CS 350 Software Engineering",
		);
		// The row stays, so focus returns to its menu, which now holds Lift removal.
		const unaActions = unaRow.getByRole("button", {
			name: "Actions for Una Unenrolled",
		});
		await expect(unaActions).toBeFocused();
		// After a reload the removal is listed, and the only action is to lift it.
		await course.reload();
		await expect(table.getByRole("row", { name: /Rex Remover/ })).toBeVisible();
		await expect(unaRow.getByTestId("course-member-removed")).toBeVisible();
		await unaActions.click();
		await expect(
			course.getByRole("menuitem", { name: "Remove from course" }),
		).toHaveCount(0);
		await expect(course.getByRole("menuitem", { name: "Lift removal" })).toBeVisible();
		await course.keyboard.press("Escape");
		const courses = (await (await course.request.get("/courses")).json()) as Array<{
			id: string;
			title: string;
		}>;
		const cs350 = courses.find((one) => one.title === "CS 350 Software Engineering");
		expect(cs350).toBeDefined();
		const members = (
			(await (await course.request.get(`/courses/${cs350?.id}/members`)).json()) as {
				members: Array<{ displayName: string; status: string; removedAt?: string }>;
			}
		).members.filter((member) => member.displayName === "Una Unenrolled");
		expect(members).toEqual([
			expect.objectContaining({ status: "removed", removedAt: expect.any(String) }),
		]);

		// Una opens Portikus from the course again: she is signed in, still removed.
		await launchAs(una, { person: "una", course: "cs350" });
		await course.reload();
		await expect(unaRow.getByTestId("course-member-removed")).toBeVisible();

		// Rex lifts the removal; the row leaves until she launches again.
		await unaActions.click();
		await course.getByRole("menuitem", { name: "Lift removal" }).click();
		const lift = course.getByTestId("dialog-lift-removal");
		await expect(lift).toContainText(
			"Lift the removal of Una Unenrolled from CS 350 Software Engineering?",
		);
		await lift.getByRole("button", { name: "Lift removal" }).click();
		await expect(lift).toBeHidden();
		await expect(course.getByTestId("course-removed")).toHaveText(
			"Lifted the removal of Una Unenrolled from CS 350 Software Engineering",
		);
		await expect(unaRow.getByTestId("course-member-removed")).toHaveCount(0);

		// Her next launch brings her back as a member.
		await launchAs(una, { person: "una", course: "cs350" });
		await course.reload();
		await expect(unaRow).toBeVisible();
		await expect(unaRow.getByTestId("course-member-removed")).toHaveCount(0);
		await expect(unaActions).toBeVisible();
	} finally {
		await unaContext.close();
		await rexContext.close();
	}
});

test("another instructor in the course has no Remove button", async ({ browser }) => {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		// A course of its own with no roster address, so no sync drops the
		// co-teacher, who is made in the database and is on no LMS roster.
		const me = await createSignedInUser(context, "student");
		const tag = me.userId.slice(0, 8);
		const name = `Co Teacher ${tag}`;
		const [course] = await query<{ id: string }>(
			`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
			 values ('e2e-coteach', $1, $2, 'E2E LMS') returning id`,
			[`coteach-${tag}`, `Co-teach ${tag}`],
		);
		if (!course) throw new Error("could not create the course");
		const [other] = await query<{ id: string }>(
			`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
			 values ('e2e-coteach', $1, $2, $3, 'student') returning id`,
			[`coteach-${tag}`, `coteach-${tag}@example.edu`, name],
		);
		if (!other) throw new Error("could not create the co-teacher");
		await query(
			`insert into lti_memberships (context_id, user_id, role, last_launch_at)
			 values ($1, $2, 'instructor', now()), ($1, $3, 'instructor', now())`,
			[course.id, me.userId, other.id],
		);

		const page = await context.newPage();
		await page.goto(`/course/${course.id}`);
		const row = page
			.getByTestId("course-members")
			.getByRole("row", { name: new RegExp(name) });
		await expect(row).toBeVisible();
		await expect(row).toContainText("Instructor");
		await expect(row.getByRole("button")).toHaveCount(0);
	} finally {
		await context.close();
	}
});

test("Shift+Tab up a long course never hides the focused Remove under the header", async ({
	browser,
}) => {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		// A course of its own, so the other tests here keep their members.
		const instructor = await createSignedInUser(context, "student");
		const tag = instructor.userId.slice(0, 8);
		const [course] = await query<{ id: string }>(
			`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
			 values ('e2e-focus', $1, $2, 'E2E LMS') returning id`,
			[`focus-${tag}`, `Focus ${tag}`],
		);
		if (!course) throw new Error("could not create the course");
		await query(
			`insert into lti_memberships (context_id, user_id, role, last_launch_at)
			 values ($1, $2, 'instructor', now())`,
			[course.id, instructor.userId],
		);
		await query(
			`with made as (
			   insert into users (oidc_issuer, oidc_subject, email, display_name, role)
			   select 'e2e-focus', 'focus-' || $2 || '-' || n,
			          'focus-' || $2 || '-' || n || '@example.edu',
			          'Focus ' || $2 || ' ' || lpad(n::text, 2, '0'), 'student'
			   from generate_series(1, 40) as n
			   returning id)
			 insert into lti_memberships (context_id, user_id, role, last_launch_at)
			 select $1, id, 'student', now() from made`,
			[course.id, tag],
		);

		const page = await context.newPage();
		await page.setViewportSize({ width: 1280, height: 600 });
		await page.goto(`/course/${course.id}`);
		const table = page.getByTestId("course-members");
		// Each row's Remove lives in its actions menu, so the menu button is what Tab reaches.
		const removes = table.getByRole("button", { name: /^Actions for / });
		await expect(removes).toHaveCount(40, { timeout: 15_000 });

		await removes.last().focus();
		const header = table.locator("thead th").first();
		const firstId = await removes.first().getAttribute("data-remove-id");
		let checked = 0;
		let reachedTop = false;
		for (let step = 0; step < 200 && !reachedTop; step++) {
			await page.keyboard.press("Shift+Tab");
			const focused = await page.evaluate(() => {
				const el = document.activeElement as HTMLElement | null;
				const id = el?.getAttribute("data-remove-id");
				if (!el || !id) return null;
				const box = el.getBoundingClientRect();
				return { id, top: box.top, bottom: box.bottom };
			});
			if (focused === null) continue;
			const headerBox = await header.boundingBox();
			const mainBox = await page.getByTestId("page-course").boundingBox();
			if (!headerBox || !mainBox) throw new Error("the header or main has no box");
			// Fully visible: below the sticky header and above the bottom of <main>.
			expect(focused.top).toBeGreaterThanOrEqual(headerBox.y + headerBox.height - 1);
			expect(focused.bottom).toBeLessThanOrEqual(mainBox.y + mainBox.height + 1);
			checked++;
			reachedTop = focused.id === firstId;
		}
		expect(reachedTop).toBe(true);
		expect(checked).toBeGreaterThanOrEqual(39);
	} finally {
		await context.close();
	}
});
