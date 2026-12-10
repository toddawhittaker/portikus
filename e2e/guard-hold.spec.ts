/**
 * The throttle hold (SPEC.md §19.4): the Held tag on the
 * Workspaces and Health tabs, and the student's words for a throttle a
 * restart does not lift. The worker does not run here, so each test writes
 * the held throttle row the worker would. Also the keep-running hold
 * (SPEC.md §6.4): setting one spends the lifecycle budget, so the control
 * shows the refusal; ending one is never refused.
 */
import { type Browser, expect, test } from "@playwright/test";
import {
	createStudent,
	expectNoViolations,
	openAdmin,
	query,
	workspacePath,
} from "./helpers";

async function holdThrottle(workspaceId: string): Promise<void> {
	await query(
		"update workspaces set cpu_throttle = $2, updated_at = now() where id = $1",
		[
			workspaceId,
			JSON.stringify({
				at: new Date().toISOString(),
				averagePercent: 97,
				thresholdPercent: 80,
				windowMinutes: 30,
				sharePercent: 25,
				allowance: "100ms/100ms",
				held: { count: 3, hours: 24 },
			}),
		],
	);
}

async function heldStudent(browser: Browser) {
	const context = await browser.newContext();
	const student = await createStudent(context);
	await context.close();
	const name = `Held ${student.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	await holdThrottle(student.workspaceId);
	return { ...student, name };
}

test("a held throttle shows Held on the Workspaces and Health tabs", async ({
	page,
	browser,
}) => {
	const student = await heldStudent(browser);
	await openAdmin(page);
	await page.getByTestId("admin-filter-text").fill(student.name);
	const row = page.getByTestId(`account-row-${student.userId}`);
	await expect(row.getByText("Throttled", { exact: true })).toBeVisible();
	await expect(row.getByText("Held", { exact: true })).toBeVisible();

	await page.goto("/admin/health");
	const list = page.getByTestId("health-guard");
	await expect(list).toBeVisible({ timeout: 15_000 });
	const healthRow = list.getByRole("row").filter({ hasText: student.name });
	await expect(healthRow.getByText("Throttled", { exact: true })).toBeVisible();
	await expect(healthRow.getByText("Held", { exact: true })).toBeVisible();
	await expectNoViolations(page);
});

for (const scheme of ["light", "dark"] as const) {
	test(`the student is told a restart keeps the throttle, and why (${scheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await createStudent(context);
		await holdThrottle(student.workspaceId);
		await page.goto(workspacePath(student.workspaceId));
		const notice = page.getByTestId("throttle-notice");
		await expect(notice).toBeVisible({ timeout: 15_000 });
		await expect(notice).toContainText(
			"It stays slowed after a restart because it was slowed 3 times in the last 24 hours.",
		);
		await expect(notice).not.toContainText("Stopping and starting the workspace");
		await expect(page.getByTestId("throttle-announce")).toContainText(
			"It stays slowed after a restart",
		);
		await expectNoViolations(page);
	});
}

// The run's lifecycle limit is raised so other specs never meet it, so the
// refusal is answered here the way the API words it (apps/api rate-limit.ts).
for (const scheme of ["dark", "light"] as const) {
	test(`a refused hold shows the lifecycle refusal, and ending the hold still works (${scheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await createStudent(context);
		// A workspace cap of its own, so the site cap another spec sets does not matter.
		await query(
			"update workspaces set guard_config = $2, keep_running_until = now() + interval '3 hours' where id = $1",
			[student.workspaceId, JSON.stringify({ keepRunningMaxHours: 12 })],
		);
		const before = await query<{ keep_running_until: Date }>(
			"select keep_running_until from workspaces where id = $1",
			[student.workspaceId],
		);
		await page.route("**/workspaces/*/keep-running", async (route) => {
			if (route.request().method() !== "PUT") return route.fallback();
			await route.fulfill({
				status: 429,
				headers: { "retry-after": "42" },
				json: {
					code: "RATE_LIMITED",
					message: "Too many requests just now. Try again in a minute.",
				},
			});
		});
		await page.goto(workspacePath(student.workspaceId));
		await expect(page.getByTestId("workspace-state")).toHaveText("Running", {
			timeout: 15_000,
		});
		await page.getByTestId("workspace-status").click();
		const dialog = page.getByTestId("dialog-workspace-status");
		const section = dialog.getByRole("region", { name: "Keep running" });
		await section.getByRole("button", { name: /^Keep running until / }).click();

		const refusal = section.getByTestId("dialog-error");
		await expect(refusal).toContainText(
			"Too many requests just now. Try again in a minute.",
		);
		await expect(refusal).toContainText("RATE_LIMITED");
		// The hold the student had is untouched.
		await expect(section.getByTestId("keep-running-status")).toBeVisible();
		const after = await query<{ keep_running_until: Date }>(
			"select keep_running_until from workspaces where id = $1",
			[student.workspaceId],
		);
		expect(after[0]?.keep_running_until).toEqual(before[0]?.keep_running_until);
		await expectNoViolations(page);

		// Ending the hold is not counted, so it goes through.
		await section.getByRole("button", { name: "Don't keep running" }).click();
		await expect(section.getByTestId("keep-running-status")).toBeHidden({
			timeout: 15_000,
		});
		const ended = await query<{ keep_running_until: Date | null }>(
			"select keep_running_until from workspaces where id = $1",
			[student.workspaceId],
		);
		expect(ended[0]?.keep_running_until).toBeNull();
	});
}
