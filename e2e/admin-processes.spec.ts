import {
	type Browser,
	type BrowserContext,
	expect,
	type Page,
	test,
} from "@playwright/test";
import {
	answerProcessStop,
	createStudent,
	openAdmin,
	openDetail,
	openToggletip,
	query,
	type TestStudent,
	workspacePath,
} from "./helpers";

/**
 * The administrator's process list and stop (SPEC.md §20.1). The worker does
 * not run here, so each test writes the
 * snapshot the worker would once carol's Refresh has made its request row,
 * and answers each stop request with what the host would have seen (ADR 0087).
 * The workspace agent plays no part.
 */

const MINER = {
	pid: 42,
	uid: 1000,
	name: "<b>miner</b>",
	startTicks: 500,
	cpuPercent: 99,
	residentBytes: 8192,
	protected: false,
};
const STUBBORN = {
	pid: 43,
	uid: 1000,
	name: "stubborn",
	startTicks: 600,
	cpuPercent: 50,
	residentBytes: 4_000_000_000,
	protected: false,
};
const AGENT = {
	pid: 9,
	uid: 0,
	name: "portikus-agent",
	startTicks: 10,
	cpuPercent: 0.2,
	residentBytes: 2048,
	protected: true,
};
/** A pane shell: the student's own uid, protected as the tmux server's child (ADR 0087). */
const PANE_SHELL = {
	pid: 93,
	uid: 1000,
	name: "bash",
	startTicks: 50,
	cpuPercent: 0.1,
	residentBytes: 1024,
	protected: true,
};

/** A student signed in through a context of its own, so carol keeps her session. */
async function studentIn(
	browser: Browser,
): Promise<TestStudent & { name: string; context: BrowserContext }> {
	const context = await browser.newContext();
	const student = await createStudent(context);
	const name = `Procs ${student.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	return { ...student, name, context };
}

/** Wait for Refresh's request row, then answer it as the worker would. */
async function answerRefresh(workspaceId: string): Promise<void> {
	await expect
		.poll(async () => {
			const rows = await query(
				"select 1 from workspace_process_snapshots where workspace_id = $1 and (taken_at is null or taken_at <= requested_at)",
				[workspaceId],
			);
			return rows.length;
		})
		.toBe(1);
	await query(
		"update workspace_process_snapshots set taken_at = now(), processes = $2, error = null where workspace_id = $1",
		[workspaceId, JSON.stringify([AGENT, STUBBORN, MINER, PANE_SHELL])],
	);
}

async function openProcesses(page: Page, name: string) {
	await openAdmin(page);
	// The process list sits on the inspector's Activity tab.
	const panel = await openDetail(page, name, {
		tab: "Activity",
		readyRegion: "Processes",
	});
	return panel.getByRole("region", { name: "Processes" });
}

test("an administrator reads the processes, stops one, and force-stops another", async ({
	page,
	browser,
}) => {
	const student = await studentIn(browser);
	const section = await openProcesses(page, student.name);
	await expect(section).toContainText("Press Refresh to read the processes.");

	await section
		.getByRole("button", { name: `Refresh processes in ${student.name}'s workspace` })
		.click();
	await answerRefresh(student.workspaceId);
	const table = section.getByTestId("processes-table");
	await expect(table).toBeVisible();
	await expect(section.getByTestId("processes-time")).toContainText("Read at");

	// Highest CPU first; the hostile name is shown as text.
	const rows = table.locator("tbody tr");
	await expect(rows.nth(0)).toContainText("<b>miner</b>");
	await expect(rows.nth(0)).toContainText("student");
	await expect(rows.nth(2)).toContainText("system");
	await expect(table.locator("b")).toHaveCount(0);
	await table.getByRole("button", { name: "Memory" }).click();
	await expect(rows.nth(0)).toContainText("stubborn");
	// The agent is protected: no Stop button, and the row says why.
	await expect(
		section.getByRole("button", { name: /Stop portikus-agent/ }),
	).toHaveCount(0);
	await expect(section.getByTestId(`processes-protected-${AGENT.pid}`)).toHaveText(
		"Protected: the system or Portikus needs this process, so it cannot be stopped here.",
	);
	// A pane shell is the student's, yet protected like the agent.
	await expect(section.getByTestId(`process-row-${PANE_SHELL.pid}`)).toContainText(
		"student",
	);
	await expect(section.getByRole("button", { name: /Stop bash/ })).toHaveCount(0);
	await expect(
		section.getByTestId(`processes-protected-${PANE_SHELL.pid}`),
	).toBeVisible();
	await expect(table.getByRole("columnheader", { name: "Memory" })).toHaveAttribute(
		"aria-sort",
		"descending",
	);

	await section.getByRole("button", { name: "Stop <b>miner</b> (PID 42)" }).click();
	const dialog = page.getByTestId("dialog-admin-stop-process");
	await expect(dialog).toContainText(
		"The student is told that an administrator stopped a process.",
	);
	await dialog.getByRole("button", { name: "Stop" }).click();
	expect(await answerProcessStop(student.workspaceId, "exited")).toBe("SIGTERM");
	await expect(dialog).toHaveCount(0);
	await expect(section.getByTestId("process-row-42")).toHaveCount(0);
	await expect(page.locator("#detail-processes")).toBeFocused();

	await section.getByRole("button", { name: "Stop stubborn (PID 43)" }).click();
	await dialog.getByRole("button", { name: "Stop" }).click();
	await answerProcessStop(student.workspaceId, "running");
	await expect(dialog.getByTestId("admin-stop-status")).toHaveText(
		"stubborn is still running.",
	);
	await dialog.getByRole("button", { name: "Force stop" }).click();
	expect(await answerProcessStop(student.workspaceId, "exited")).toBe("SIGKILL");
	await expect(dialog).toHaveCount(0);
	await expect(section.getByTestId("process-row-43")).toHaveCount(0);

	// The student sees the notice in their history.
	const context = student.context;
	const studentPage = await context.newPage();
	await studentPage.goto(workspacePath(student.workspaceId));
	await expect(studentPage.getByTestId("app-header")).toBeVisible({ timeout: 15_000 });
	await studentPage.getByTestId("me").click();
	await studentPage.getByRole("menuitem", { name: "Notifications" }).click();
	// Two stops ended processes; the Stop that stubborn survived told nobody.
	await expect(
		studentPage
			.getByTestId("dialog-notifications")
			.getByTestId("notification")
			.filter({ hasText: "An administrator stopped a process in your workspace" }),
	).toHaveCount(2);
	await context.close();
});

test("a stop the host refuses points the administrator to the workspace's Stop", async ({
	page,
	browser,
}) => {
	const student = await studentIn(browser);
	const section = await openProcesses(page, student.name);
	await section
		.getByRole("button", { name: `Refresh processes in ${student.name}'s workspace` })
		.click();
	await answerRefresh(student.workspaceId);
	await section.getByRole("button", { name: "About Protected processes" }).click();
	await expect(openToggletip(page)).toContainText(
		"as the host reports them. They cannot be stopped here; stop the whole workspace with Stop instead.",
	);
	await page.keyboard.press("Escape");

	await section.getByRole("button", { name: "Stop <b>miner</b> (PID 42)" }).click();
	const dialog = page.getByTestId("dialog-admin-stop-process");
	await dialog.getByRole("button", { name: "Stop" }).click();
	// The snapshot lists miner as stoppable, but by now the host protects it.
	await answerProcessStop(student.workspaceId, "protected");
	await expect(dialog).toContainText(
		"Portikus protects this process. Stop the whole workspace with Stop instead.",
	);
	await expect(section.getByTestId("process-row-42")).toBeVisible();
	await student.context.close();
});

test("a stopped workspace offers no Refresh", async ({ page, browser }) => {
	const student = await studentIn(browser);
	await query(
		"update workspaces set state = 'stopped', desired_state = 'stopped' where id = $1",
		[student.workspaceId],
	);
	const section = await openProcesses(page, student.name);
	await expect(section).toContainText("The workspace is not running.");
	await expect(section.getByRole("button", { name: /Refresh processes/ })).toHaveCount(
		0,
	);
});

test("the keyboard alone reads the list and stops a process", async ({
	page,
	browser,
}) => {
	const student = await studentIn(browser);
	const section = await openProcesses(page, student.name);
	const refresh = section.getByRole("button", { name: /Refresh processes/ });
	await refresh.focus();
	await page.keyboard.press("Enter");
	await answerRefresh(student.workspaceId);
	await expect(section.getByTestId("processes-table")).toBeVisible();

	const stop = section.getByRole("button", { name: "Stop <b>miner</b> (PID 42)" });
	// Refresh sits beside the section heading, so Tab walks on through the table's buttons.
	for (let i = 0; i < 20; i += 1) {
		await page.keyboard.press("Tab");
		if (await stop.evaluate((el) => el === document.activeElement)) break;
	}
	await expect(stop).toBeFocused();
	await page.keyboard.press("Enter");
	const dialog = page.getByTestId("dialog-admin-stop-process");
	await expect(dialog).toBeVisible();
	// Escape cancels and returns focus to the Stop button.
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(stop).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(dialog.getByRole("button", { name: "Stop" })).toBeVisible();
	await dialog.getByRole("button", { name: "Stop" }).focus();
	await page.keyboard.press("Enter");
	await answerProcessStop(student.workspaceId, "exited");
	await expect(section.getByTestId("process-row-42")).toHaveCount(0);
	await expect(page.locator("#detail-processes")).toBeFocused();
});
