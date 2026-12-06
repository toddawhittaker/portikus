/**
 * Closing a course at the end of term (SPEC.md section 5.2): its students
 * get a download-only page, enforced by the API, until it is reopened; a
 * student with another open course keeps everything; administrators close,
 * reopen and lift removals from the Sign-in tab. CS 360 and CS 370, with
 * Cora, Cleo and Otto, belong to this spec alone.
 */
import { readFile } from "node:fs/promises";
import {
	type Browser,
	type BrowserContext,
	expect,
	type Page,
	test,
} from "@playwright/test";
import {
	createProject,
	FAKE_AGENT_TOKEN,
	loginAs,
	query,
	toast,
	WEB_ORIGIN,
} from "./helpers";
import {
	launchAs,
	ltiUsers,
	openCourseTab,
	type PersonKey,
	startLaunch,
} from "./lti-helpers";

// Each test closes or reopens CS 360, so they take turns.
test.describe.configure({ mode: "serial" });

const CS360 = "CS 360 Capstone";

async function cs360Id(): Promise<string> {
	const [row] = await query<{ id: string }>(
		"select id from lti_contexts where context_id = 'mock-course-cs360'",
	);
	if (!row) throw new Error("CS 360 has not been launched yet");
	return row.id;
}

/** Each test starts with CS 360 open and nobody removed, whatever an earlier run left. */
async function openCs360(): Promise<void> {
	await query(
		"update lti_contexts set closed_at = null, closed_by = null where context_id = 'mock-course-cs360'",
	);
	await query(
		`delete from lti_membership_removals
		 where context_id in (select id from lti_contexts where context_id = 'mock-course-cs360')`,
	);
}

async function userId(person: PersonKey): Promise<string> {
	const [row] = await ltiUsers(person);
	if (!row) throw new Error(`${person} has not launched yet`);
	return row.id;
}

/** The workspace a launch made, given the fake agent so its projects list and download. */
async function workspaceOf(person: PersonKey, state: string): Promise<string> {
	const [row] = await query<{ id: string }>(
		"select id from workspaces where owner_user_id = $1",
		[await userId(person)],
	);
	if (!row) throw new Error(`${person} has no workspace`);
	await query(
		`update workspaces
		    set state = $2, desired_state = $3, agent_address = '127.0.0.1',
		        agent_token = $4, updated_at = now()
		  where id = $1`,
		[
			row.id,
			state,
			state === "running" ? "running" : "stopped",
			`${FAKE_AGENT_TOKEN}:${row.id}`,
		],
	);
	return row.id;
}

/** A same-origin request from the page, as the app itself would send it. */
async function call(
	page: Page,
	method: string,
	url: string,
): Promise<{ status: number; code?: string }> {
	return page.evaluate(
		async ({ method, url }) => {
			const res = await fetch(url, {
				method,
				headers: method === "GET" ? {} : { "content-type": "application/json" },
				body: method === "GET" ? undefined : "{}",
			});
			const text = await res.text();
			let code: string | undefined;
			try {
				code = (JSON.parse(text) as { code?: string }).code;
			} catch {
				code = undefined;
			}
			return { status: res.status, code };
		},
		{ method, url },
	);
}

/** Whether the workspace socket opens for this page's session. */
function socketOpens(page: Page, workspaceId: string): Promise<boolean> {
	return page.evaluate(
		(id) =>
			new Promise<boolean>((resolve) => {
				const socket = new WebSocket(
					`${location.origin.replace(/^http/, "ws")}/workspaces/${id}/ws`,
				);
				socket.onopen = () => {
					socket.close();
					resolve(true);
				};
				socket.onerror = () => resolve(false);
				socket.onclose = () => resolve(false);
			}),
		workspaceId,
	);
}

async function newContext(browser: Browser) {
	return browser.newContext({ baseURL: WEB_ORIGIN, acceptDownloads: true });
}

async function closeAll(...contexts: BrowserContext[]) {
	for (const context of contexts) await context.close();
}

test("a closed course leaves its students only their downloads, until it reopens", async ({
	browser,
}) => {
	const cleoContext = await newContext(browser);
	const ottoContext = await newContext(browser);
	const coraContext = await newContext(browser);
	try {
		await openCs360();
		const cleo = await cleoContext.newPage();
		await launchAs(cleo, { person: "cleo", course: "cs360" });
		const otto = await ottoContext.newPage();
		await launchAs(otto, { person: "otto", course: "cs370" });
		await launchAs(otto, { person: "otto", course: "cs360" });

		const workspaceId = await workspaceOf("cleo", "stopped");
		const kept = await createProject(workspaceId, { name: "Final Project" });
		const old = await createProject(workspaceId, { name: "Lab One" });
		await query(
			"update projects set state = 'archived', archived_at = now() where id = $1",
			[old.id],
		);
		const ottoWorkspace = await workspaceOf("otto", "running");

		// Cora closes CS 360 from its Course page.
		const cora = await coraContext.newPage();
		await launchAs(cora, { person: "cora", course: "cs360" });
		const course = await openCourseTab(cora);
		await expect(course.getByRole("heading", { level: 1, name: CS360 })).toBeVisible();
		await course.getByRole("button", { name: "Close course" }).click();
		const dialog = course.getByTestId("dialog-close-course");
		await expect(dialog).toContainText(`Close ${CS360}?`);
		await expect(dialog).toContainText("only downloads their projects");
		await dialog.getByRole("button", { name: "Close course" }).click();
		await expect(dialog).toBeHidden();
		await expect(course.getByTestId("course-closed-badge")).toHaveText("Closed");
		await expect(course.getByTestId("course-closed-note")).toContainText("Closed");
		// Focus stays on the same control, now Reopen course, and the change is announced.
		await expect(course.getByRole("button", { name: "Reopen course" })).toBeFocused();
		await expect(course.getByTestId("course-removed")).toHaveText(`Closed ${CS360}`);
		// Instructors keep the page and its roster.
		await course.reload();
		await expect(course.getByTestId("course-members")).toContainText("Cleo Closed");

		// Cleo launches from the closed course and gets only the download page.
		await startLaunch(cleo, { person: "cleo", course: "cs360" });
		await expect(cleo).toHaveURL(/\/course-closed$/, { timeout: 30_000 });
		await expect(
			cleo.getByRole("heading", { level: 1, name: "Your course has ended" }),
		).toBeVisible();
		const list = cleo.getByTestId("course-closed-projects");
		await expect(list.getByRole("listitem")).toHaveCount(2);
		await expect(
			list.getByRole("listitem").filter({ hasText: "Lab One" }),
		).toContainText("Archived");
		// Nothing on the page leads into the workspace.
		await expect(cleo.getByTestId("page-course-closed").getByRole("link")).toHaveCount(
			0,
		);
		await expect(cleo.getByTestId("app-header")).toHaveCount(0);

		// Download starts the stopped workspace, waits for it, then saves the zip.
		const download = cleo.waitForEvent("download", { timeout: 30_000 });
		await list.getByRole("button", { name: "Download Final Project" }).click();
		await expect(cleo.getByTestId("course-closed-status")).toHaveText(
			"Starting your workspace to download Final Project. This can take a minute.",
		);
		await expect
			.poll(async () => {
				const [row] = await query<{ desired_state: string }>(
					"select desired_state from workspaces where id = $1",
					[workspaceId],
				);
				return row?.desired_state;
			})
			.toBe("running");
		// The worker that would start it is not running here; stand in for it.
		await query(
			"update workspaces set state = 'running', updated_at = now() where id = $1",
			[workspaceId],
		);
		const zip = await download;
		expect(zip.suggestedFilename()).toBe(`${kept.slug}.zip`);
		const bytes = await readFile((await zip.path()) as string);
		expect(bytes.subarray(0, 2).toString()).toBe("PK");
		expect(bytes.toString("latin1")).toContain(`${kept.slug}/README.md`);
		await expect(cleo.getByTestId("course-closed-status")).toHaveText(
			"The download of Final Project has started.",
		);

		// The workspace, its terminals, files and agents are refused, by the API too.
		await cleo.goto(`/workspaces/${workspaceId}/projects/${kept.id}`);
		await expect(cleo).toHaveURL(/\/course-closed$/);
		for (const [method, url] of [
			["GET", `/workspaces/${workspaceId}/terminals`],
			["POST", `/workspaces/${workspaceId}/terminals`],
			["GET", `/workspaces/${workspaceId}/agent-meter`],
			["GET", `/workspaces/${workspaceId}/projects/${kept.id}/git/status`],
			["POST", `/workspaces/${workspaceId}/preview-grants`],
			["POST", `/workspaces/${workspaceId}/stop`],
		] as const) {
			expect(await call(cleo, method, url), `${method} ${url}`).toEqual({
				status: 403,
				code: "COURSE_CLOSED",
			});
		}
		expect(await socketOpens(cleo, workspaceId)).toBe(false);
		// The list and the download stay allowed.
		expect(
			(await call(cleo, "GET", `/workspaces/${workspaceId}/projects`)).status,
		).toBe(200);

		// Otto is in CS 370 too, which is open, so nothing changed for him.
		expect((await call(otto, "GET", "/auth/me")).status).toBe(200);
		const ottoMe = await otto.evaluate(async () => (await fetch("/auth/me")).json());
		expect(ottoMe.postCourse).toBe(false);
		expect(
			(await call(otto, "GET", `/workspaces/${ottoWorkspace}/terminals`)).status,
		).toBe(200);
		await otto.goto(`/workspaces/${ottoWorkspace}`);
		await expect(otto).toHaveURL(new RegExp(`/workspaces/${ottoWorkspace}`));
		await expect(otto.getByTestId("app-header")).toBeVisible();

		// Cora reopens; Cleo's next request has everything back.
		await course.getByRole("button", { name: "Reopen course" }).click();
		const reopen = course.getByTestId("dialog-reopen-course");
		await reopen.getByRole("button", { name: "Reopen course" }).click();
		await expect(course.getByTestId("course-closed-badge")).toHaveCount(0);
		await expect(course.getByRole("button", { name: "Close course" })).toBeFocused();
		expect(
			(await call(cleo, "GET", `/workspaces/${workspaceId}/terminals`)).status,
		).toBe(200);
		await cleo.reload();
		await expect(cleo).toHaveURL(new RegExp(`/workspaces/${workspaceId}`), {
			timeout: 15_000,
		});
		await expect(cleo.getByTestId("app-header")).toBeVisible();
	} finally {
		await openCs360();
		await closeAll(cleoContext, ottoContext, coraContext);
	}
});

test("an administrator closes and reopens a course and lifts a removal on the Sign-in tab", async ({
	browser,
	page,
}) => {
	const cleoContext = await newContext(browser);
	const coraContext = await newContext(browser);
	try {
		await openCs360();
		const cleo = await cleoContext.newPage();
		await launchAs(cleo, { person: "cleo", course: "cs360" });
		const cora = await coraContext.newPage();
		await launchAs(cora, { person: "cora", course: "cs360" });
		const courseId = await cs360Id();

		await loginAs(page, "carol");
		await page.goto("/admin/signin");
		const row = page
			.getByRole("region", { name: "Courses" })
			.getByTestId("courses-row")
			.filter({ hasText: CS360 });
		await expect(row).toBeVisible({ timeout: 15_000 });
		await expect(row.getByTestId("courses-row-closed")).toHaveCount(0);

		await row.getByRole("button", { name: `Close ${CS360}` }).click();
		const dialog = page.getByTestId("dialog-close-course");
		await expect(dialog).toContainText(`Close ${CS360}?`);
		await dialog.getByRole("button", { name: "Close course" }).click();
		await expect(toast(page, `${CS360} is closed`)).toBeVisible();
		await expect(row.getByTestId("courses-row-closed")).toContainText("Closed");
		await expect(row.getByRole("button", { name: `Reopen ${CS360}` })).toBeFocused();
		const closedMe = await cleo.evaluate(async () => (await fetch("/auth/me")).json());
		expect(closedMe.postCourse).toBe(true);
		await cleo.reload();
		await expect(cleo).toHaveURL(/\/course-closed$/, { timeout: 15_000 });

		await row.getByRole("button", { name: `Reopen ${CS360}` }).click();
		await page
			.getByTestId("dialog-reopen-course")
			.getByRole("button", { name: "Reopen course" })
			.click();
		await expect(row.getByTestId("courses-row-closed")).toHaveCount(0);
		await expect(row.getByRole("button", { name: `Close ${CS360}` })).toBeFocused();
		const openMe = await cleo.evaluate(async () => (await fetch("/auth/me")).json());
		expect(openMe.postCourse).toBe(false);

		// Cora removes Cleo; the administrator sees the removal and lifts it.
		const cleoId = await userId("cleo");
		expect(
			(await call(cora, "POST", `/courses/${courseId}/members/${cleoId}/remove`))
				.status,
		).toBe(200);
		await page.reload();
		await row.getByText("Removed students").click();
		await expect(row.getByText("Cleo Closed", { exact: true })).toBeVisible();
		await row.getByRole("button", { name: "Lift removal of Cleo Closed" }).click();
		const lift = page.getByTestId("dialog-lift-removal");
		await expect(lift).toContainText(`Lift the removal of Cleo Closed from ${CS360}?`);
		await lift.getByRole("button", { name: "Lift removal" }).click();
		await expect(row.getByText("Nobody is removed from this course.")).toBeVisible();
		// The row is gone, so focus lands on the list's summary.
		await expect(row.locator("summary")).toBeFocused();
		const removals = await query(
			"select 1 from lti_membership_removals where context_id = $1 and user_id = $2",
			[courseId, cleoId],
		);
		expect(removals).toEqual([]);

		// Lifted, Cleo is a member again at her next launch.
		await launchAs(cleo, { person: "cleo", course: "cs360" });
		const memberships = await query(
			"select role from lti_memberships where context_id = $1 and user_id = $2",
			[courseId, cleoId],
		);
		expect(memberships).toEqual([{ role: "student" }]);

		// On the Course page, Cora removes Cleo again and lifts it there.
		const course = await openCourseTab(cora);
		const cleoRow = course
			.getByTestId("course-members")
			.getByRole("row", { name: /Cleo Closed/ });
		await cleoRow.getByRole("button", { name: "Actions for Cleo Closed" }).click();
		await course.getByRole("menuitem", { name: "Remove from course" }).click();
		await course
			.getByTestId("dialog-remove-member")
			.getByRole("button", { name: "Remove from course" })
			.click();
		await expect(cleoRow.getByTestId("course-member-removed")).toBeVisible();
		const cleoActions = cleoRow.getByRole("button", {
			name: "Actions for Cleo Closed",
		});
		await expect(cleoActions).toBeFocused();
		await cleoActions.click();
		await course.getByRole("menuitem", { name: "Lift removal" }).click();
		await course
			.getByTestId("dialog-lift-removal")
			.getByRole("button", { name: "Lift removal" })
			.click();
		await expect(cleoRow.getByTestId("course-member-removed")).toHaveCount(0);
		// Focus moves to the next row's Actions, or the heading when none is left.
		await expect
			.poll(() =>
				course.evaluate(() => {
					const el = document.activeElement;
					return (
						el?.id === "course-title" ||
						(el?.getAttribute("aria-label")?.startsWith("Actions for ") ?? false)
					);
				}),
			)
			.toBe(true);
		await expect(cleoActions).toHaveCount(0);
	} finally {
		await openCs360();
		await closeAll(cleoContext, coraContext);
	}
});
