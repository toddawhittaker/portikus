/**
 * A person removed while their course account was linked to an SSO account
 * keeps a removal under each account after the unlink. The Course page lists
 * them once, under the course account's name, and one Lift removal clears
 * both (SPEC.md section 5.2). The course here belongs to this spec alone.
 */
import { expect, test } from "@playwright/test";
import {
	createSignedInUser,
	query,
	settledAxe,
	WCAG_TAGS,
	WEB_ORIGIN,
} from "./helpers";

test("an unlinked pair's removal is one row, and one lift clears both accounts", async ({
	browser,
}) => {
	const context = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		const instructor = await createSignedInUser(context, "student");
		const tag = instructor.userId.slice(0, 8);
		const platform = `https://e2e-once-${tag}.test.invalid`;
		const title = `Once ${tag}`;
		const [course] = await query<{ id: string }>(
			`insert into lti_contexts (platform_issuer, context_id, title, platform_name)
			 values ($1, $2, $3, 'E2E LMS') returning id`,
			[platform, `once-${tag}`, title],
		);
		if (!course) throw new Error("could not create the course");
		await query(
			`insert into lti_memberships (context_id, user_id, role, last_launch_at)
			 values ($1, $2, 'instructor', now())`,
			[course.id, instructor.userId],
		);
		const people = await query<{ id: string; display_name: string }>(
			`insert into users (oidc_issuer, oidc_subject, email, display_name, role)
			 values ($1, $2, null, $3, 'student'),
			        ('https://e2e-sso.test.invalid', $4, null, $5, 'student'),
			        ($1, $6, null, $7, 'student')
			 returning id, display_name`,
			[
				`lti:${platform}`,
				`pat-${tag}`,
				`Pat Paired ${tag}`,
				`pat-sso-${tag}`,
				`Patricia SSO ${tag}`,
				`ola-${tag}`,
				`Ola Other ${tag}`,
			],
		);
		const idOf = (prefix: string) => {
			const found = people.find((p) => p.display_name.startsWith(prefix));
			if (!found) throw new Error(`no ${prefix}`);
			return found.id;
		};
		const pat = idOf("Pat Paired");
		const patSso = idOf("Patricia SSO");
		const ola = idOf("Ola Other");
		// What an unlink leaves: the SSO account's removal and the course
		// account's copy, with one stamp and one remover. Ola's is separate.
		await query(
			`insert into lti_membership_removals (context_id, user_id, removed_at, removed_by)
			 values ($1, $2, '2026-11-02 09:15:00.123456+00', $5),
			        ($1, $3, '2026-11-02 09:15:00.123456+00', $5),
			        ($1, $4, '2026-11-03 10:00:00+00', $5)`,
			[course.id, pat, patSso, ola, instructor.userId],
		);

		const page = await context.newPage();
		await page.goto(`/course/${course.id}`);
		const table = page.getByTestId("course-members");
		const patRow = table.getByRole("row", { name: new RegExp(`Pat Paired ${tag}`) });
		const olaRow = table.getByRole("row", { name: new RegExp(`Ola Other ${tag}`) });
		await expect(patRow).toHaveCount(1);
		await expect(patRow.getByTestId("course-member-removed")).toContainText("Removed");
		await expect(olaRow.getByTestId("course-member-removed")).toContainText("Removed");
		// The SSO account's name never shows: one person, one row.
		await expect(table.getByRole("row", { name: /Patricia SSO/ })).toHaveCount(0);
		await expect(table.getByTestId("course-member-removed")).toHaveCount(2);
		const axe = await (await settledAxe(page))
			.withTags(WCAG_TAGS)
			.include('[data-testid="course-members"]')
			.analyze();
		expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

		const patActions = patRow.getByRole("button", {
			name: `Actions for Pat Paired ${tag}`,
		});
		await patActions.click();
		await page
			.getByRole("menu", { name: `Actions for Pat Paired ${tag}` })
			.getByRole("menuitem", { name: "Lift removal" })
			.click();
		// Named for the course account alone, as the row is.
		const dialog = page.getByRole("alertdialog", {
			name: `Lift the removal of Pat Paired ${tag} from ${title}?`,
			exact: true,
		});
		await expect(dialog).toBeVisible();
		await dialog.getByRole("button", { name: "Lift removal" }).click();
		await expect(dialog).toBeHidden();
		await expect(page.getByTestId("course-removed")).toHaveText(
			`Lifted the removal of Pat Paired ${tag} from ${title}`,
		);
		await expect(patRow).toHaveCount(0);
		await expect(olaRow.getByTestId("course-member-removed")).toBeVisible();

		// Both accounts' rows are gone, Ola's stays, and the audit has one lift.
		const left = await query<{ user_id: string }>(
			"select user_id from lti_membership_removals where context_id = $1",
			[course.id],
		);
		expect(left.map((row) => row.user_id)).toEqual([ola]);
		const lifted = await query<{ target: string; metadata: unknown }>(
			`select target, metadata from audit_events
			 where action = 'course.removal_lifted' and metadata->>'contextId' = $1`,
			[course.id],
		);
		expect(lifted).toEqual([
			{ target: pat, metadata: { contextId: course.id, alsoLifted: [patSso] } },
		]);

		// After a reload the lifted person is still listed nowhere.
		await page.reload();
		await expect(olaRow).toBeVisible();
		await expect(
			table.getByRole("row", { name: /Pat Paired|Patricia SSO/ }),
		).toHaveCount(0);
	} finally {
		await context.close();
	}
});
