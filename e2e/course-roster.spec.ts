/**
 * Roster sync from the Course page (SPEC.md section 8.6, ADR 0058): people on
 * the learning system's roster who never opened Portikus show as Not started,
 * and a person dropped from the roster leaves the page after the next sync.
 * CS 330 and its instructor Roy belong to this spec alone, so its roster
 * changes cannot reach another spec's course. A roster that names another
 * course, or one fetched before a newer launch, changes nothing; a member
 * removed in Portikus stays removed (SPEC.md 5.2, 24.1).
 */
import { type Browser, expect, type Page, test } from "@playwright/test";
import { query, WEB_ORIGIN } from "./helpers";
import { changeRoster, launchAs, ltiUsers, openCourseTab } from "./lti-helpers";

test.describe.configure({ mode: "serial" });

test.afterEach(async ({ request }) => {
	// Undo only this spec's change; a full reset would undo other specs' drops.
	await changeRoster(request, { action: "add", course: "cs330", person: "lee" });
	await changeRoster(request, { action: "right_course", course: "cs330" });
	await changeRoster(request, { action: "delay", course: "cs330", ms: 0 });
	await query(
		`delete from lti_membership_removals r using lti_contexts c
		 where c.id = r.context_id and c.context_id = 'mock-course-cs330'`,
	);
});

/** Lee and Roy launch CS 330; Roy's Course tab is open. */
async function leeAndRoy(browser: Browser) {
	const leeContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	const royContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	const lee = await leeContext.newPage();
	await launchAs(lee, { person: "lee", course: "cs330" });
	const roy = await royContext.newPage();
	await launchAs(roy, { person: "roy", course: "cs330" });
	const course = await openCourseTab(roy);
	// Let the sync that opening the page may start finish first.
	await expect(course.getByTestId("roster-status")).toContainText(
		/Last (synced|tried)/,
	);
	await expect(
		course.getByRole("button", { name: "Sync roster", exact: true }),
	).toBeVisible();
	const close = async () => {
		await leeContext.close();
		await royContext.close();
	};
	return { lee, course, close };
}

function leeRow(course: Page) {
	return course.getByTestId("course-members").getByRole("row", { name: /Lee Learner/ });
}

async function syncRoster(course: Page) {
	await course.getByRole("button", { name: "Sync roster" }).click();
}

async function leeId(): Promise<string> {
	const [lee] = await ltiUsers("lee");
	if (!lee) throw new Error("Lee has not launched");
	return lee.id;
}

test("an instructor syncs the roster: roster-only people read Not started and a dropped member vanishes", async ({
	browser,
	request,
}) => {
	const leeContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	const royContext = await browser.newContext({ baseURL: WEB_ORIGIN });
	try {
		await launchAs(await leeContext.newPage(), { person: "lee", course: "cs330" });

		const roy = await royContext.newPage();
		await launchAs(roy, { person: "roy", course: "cs330" });
		const course = await openCourseTab(roy);
		const table = course.getByTestId("course-members");
		const status = course.getByTestId("roster-status");
		const leeRow = table.getByRole("row", { name: /Lee Learner/ });

		await course.getByRole("button", { name: "Sync roster" }).click();
		await expect(course.getByTestId("roster-sync")).toContainText("Roster synced:");
		await expect(status).toContainText("Last synced");
		await expect(status.locator("time")).toBeVisible();

		for (const name of [/Rosa Rosterly/, /Ned Notyet/]) {
			const row = table.getByRole("row", { name });
			await expect(row).toContainText("Not started");
			await expect(row).toContainText("Never");
			await expect(row.getByRole("button")).toHaveCount(0);
		}
		await expect(leeRow).toBeVisible();
		await expect(leeRow).not.toContainText("Not started");

		await changeRoster(request, { action: "drop", course: "cs330", person: "lee" });
		await course.getByRole("button", { name: "Sync roster" }).click();
		await expect(leeRow).toHaveCount(0);
		// The row can go a moment before the sync stops being busy and announces.
		await expect(course.getByTestId("roster-sync")).toHaveText(
			/^Roster synced: .* [1-9]\d* removed,/,
		);
		await expect(table.getByRole("row", { name: /Rosa Rosterly/ })).toContainText(
			"Not started",
		);
	} finally {
		await leeContext.close();
		await royContext.close();
	}
});

test("a roster that names another course changes nothing; the right course's roster then applies", async ({
	browser,
	request,
}) => {
	const { course, close } = await leeAndRoy(browser);
	try {
		const sync = course.getByTestId("roster-sync");
		await expect(leeRow(course)).toBeVisible();
		await changeRoster(request, { action: "drop", course: "cs330", person: "lee" });
		await changeRoster(request, { action: "wrong_course", course: "cs330" });
		await syncRoster(course);
		await expect(sync).toContainText("Roster not synced.");
		await expect(leeRow(course)).toBeVisible();
		await expect(leeRow(course)).not.toContainText("Not started");

		await changeRoster(request, { action: "right_course", course: "cs330" });
		await syncRoster(course);
		await expect(sync).toContainText("Roster synced:");
		await expect(leeRow(course)).toHaveCount(0);
	} finally {
		await close();
	}
});

test("a launch during a slow sync keeps the newer membership on the Course page", async ({
	browser,
	request,
}) => {
	// The held roster answer runs twice: once stale, once retried.
	test.setTimeout(90_000);
	const { lee, course, close } = await leeAndRoy(browser);
	try {
		const since = new Date().toISOString();
		const id = await leeId();
		// The roster the sync first fetches no longer lists Lee.
		await changeRoster(request, { action: "drop", course: "cs330", person: "lee" });
		await changeRoster(request, { action: "delay", course: "cs330", ms: 8000 });
		await syncRoster(course);
		// Meanwhile Lee enrols again and launches.
		await launchAs(lee, { person: "lee", course: "cs330" });
		await changeRoster(request, { action: "add", course: "cs330", person: "lee" });

		await expect(course.getByTestId("roster-sync")).toContainText("Roster synced:", {
			timeout: 40_000,
		});
		await course.reload();
		await expect(leeRow(course)).toBeVisible();
		await expect(leeRow(course)).not.toContainText("Not started");
		const removed = await query(
			`select 1 from audit_events
			 where action = 'course.member_removed' and target = $1 and at > $2`,
			[id, since],
		);
		expect(removed).toEqual([]);
	} finally {
		await close();
	}
});

test("a member removed in Portikus who launches again stays removed, even after a roster sync", async ({
	browser,
}) => {
	const { lee, course, close } = await leeAndRoy(browser);
	try {
		const id = await leeId();
		const table = course.getByTestId("course-members");
		await leeRow(course)
			.getByRole("button", { name: "Actions for Lee Learner" })
			.click();
		await course
			.getByRole("menu", { name: "Actions for Lee Learner" })
			.getByRole("menuitem", { name: "Remove from course" })
			.click();
		const dialog = course.getByTestId("dialog-remove-member");
		await dialog.getByRole("button", { name: "Remove from course" }).click();
		await expect(dialog).toBeHidden();

		// Lee opens Portikus from the course again, and the LMS still lists Lee.
		await launchAs(lee, { person: "lee", course: "cs330" });
		await syncRoster(course);
		await expect(course.getByTestId("roster-sync")).toContainText("Roster synced:");
		await course.reload();
		await expect(table).toBeVisible();
		await expect(leeRow(course)).toHaveCount(1);
		await expect(leeRow(course)).not.toContainText("Not started");
		// Still removed: the row says so, and its menu only lifts the removal.
		await expect(leeRow(course).getByTestId("course-member-removed")).toBeVisible();
		await leeRow(course)
			.getByRole("button", { name: "Actions for Lee Learner" })
			.click();
		const menu = course.getByRole("menu", { name: "Actions for Lee Learner" });
		await expect(menu.getByRole("menuitem", { name: "Lift removal" })).toBeVisible();
		await expect(
			menu.getByRole("menuitem", { name: "Remove from course" }),
		).toHaveCount(0);
		await course.keyboard.press("Escape");

		const [cs330] = await query<{ id: string }>(
			"select id from lti_contexts where context_id = 'mock-course-cs330'",
		);
		const body = (await (
			await course.request.get(`/courses/${cs330?.id}/members`)
		).json()) as {
			members: Array<{ displayName: string; status: string; removedAt?: string }>;
		};
		expect(
			body.members.filter((member) => member.displayName === "Lee Learner"),
		).toEqual([
			expect.objectContaining({ status: "removed", removedAt: expect.any(String) }),
		]);
		const memberships = await query(
			`select 1 from lti_memberships m join lti_contexts c on c.id = m.context_id
			 where c.context_id = 'mock-course-cs330' and m.user_id = $1`,
			[id],
		);
		expect(memberships).toEqual([]);
	} finally {
		await close();
	}
});
