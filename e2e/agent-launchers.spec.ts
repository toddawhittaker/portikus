/**
 * Coding-agent launchers and the URL broker prompt (SPEC.md §10.2,
 * BROWSER-HANDLING.md §18, §25.2).
 */
import { expect, test } from "@playwright/test";
import { join, newCourse } from "./course-profile-helpers";
import {
	createProject,
	createStudent,
	expectNoViolations,
	pushEvent,
	terminalIds,
	workspacePath,
	workTabs,
} from "./helpers";

test("Claude Code starts from the New menu", async ({ page, context }) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Agent Launch" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });

	const posted = page.waitForRequest(
		(request) => request.method() === "POST" && request.url().includes("/terminals"),
	);
	await page.getByTestId("launcher").click();
	await page.getByTestId("launcher-claude").click();
	const request = await posted;
	expect(request.postDataJSON()).toEqual({
		projectId: project.id,
		agent: "claude",
	});
	expect(request.postData() ?? "").not.toContain("command");
	await expect(page.getByRole("tab", { name: /Claude Code/ })).toBeVisible();
});

/** The empty work area offers a terminal and each agent's chat (SPEC.md §8.3). */
test("the empty work area's Open a terminal button opens a terminal", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Empty Start" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByText("No terminals open")).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("launcher")).toHaveAccessibleName("New tab");

	await page.getByRole("button", { name: "Open a terminal" }).click();
	await expect(page.getByRole("tab", { name: /Terminal/ })).toBeVisible();
});

for (const agent of ["claude", "codex"] as const) {
	test(`the empty work area's ${agent} button opens that agent's chat`, async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Empty Agent" });
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByText("No terminals open")).toBeVisible({ timeout: 15_000 });
		await expect(
			page.getByText("Open a terminal or start a coding agent."),
		).toBeVisible();

		const posted = page.waitForRequest(
			(request) => request.method() === "POST" && request.url().includes("/terminals"),
		);
		await page.getByTestId(`empty-open-${agent}`).click();
		expect((await posted).postDataJSON()).toEqual({
			projectId: project.id,
			kind: "chat",
			agent,
		});
		await expect
			.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
			.toBe(1);
		const [id] = await terminalIds(student.workspaceId, project.id);
		await expect(page.getByTestId(`chat-view-${id}`)).toBeVisible({ timeout: 15_000 });
		await expect(page.getByRole("tab", { name: /Claude Code|Codex/ })).toBeVisible();
	});
}

test("the empty work area's buttons tab in order, an agent button opens its chat at the message box, and a double press opens one tab", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Empty Keys" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByText("No terminals open")).toBeVisible({ timeout: 15_000 });

	// Agent buttons read as chats to a screen reader, not as the terminal programs.
	const terminal = page.getByRole("button", { name: "Open a terminal" });
	const claude = page.getByRole("button", { name: "Claude Code chat" });
	const codex = page.getByRole("button", { name: "Codex chat" });
	await terminal.focus();
	await expect(terminal).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(claude).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(codex).toBeFocused();

	// A slow answer leaves time for a second press before the tab exists.
	let posts = 0;
	await page.route("**/terminals", async (route) => {
		if (route.request().method() === "POST") {
			posts += 1;
			await new Promise((resolve) => setTimeout(resolve, 600));
		}
		await route.continue();
	});
	await page.keyboard.press("Shift+Tab");
	await expect(claude).toBeFocused();
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");

	const chat = page.locator('[data-testid^="chat-view-"]');
	await expect(chat).toBeVisible({ timeout: 15_000 });
	await expect(chat.getByTestId("chat-composer-input")).toBeFocused();
	await expect(page.getByRole("tab", { name: /Claude Code/ })).toHaveCount(1);
	expect(posts).toBe(1);
	expect(await terminalIds(student.workspaceId, project.id)).toHaveLength(1);
});

test("the empty work area passes the accessibility check in the dark theme", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Empty Axe" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(page.getByText("No terminals open")).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("empty-open-claude")).toBeVisible();
	await expect(page.getByTestId("empty-open-codex")).toBeVisible();
	await expectNoViolations(page);
});

test("a javascript URL is refused and an https URL opens only after the click", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Broker" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });

	const javascript = {
		type: "browser.open.request",
		requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		workspaceId: student.workspaceId,
		url: "javascript:alert(1)",
		brokerClass: "external",
		requestedAt: "2026-01-01T00:00:00.000Z",
	};
	// A subscriber can be a socket that is already closing (React's development
	// double mount opens one and drops it), so a frame it takes can be lost.
	// Push again until the dialog shows; the page ignores a repeated requestId.
	const dialog = page.getByTestId("browser-open-dialog");
	await expect
		.poll(
			async () => {
				await pushEvent(student.workspaceId, project.slug, javascript);
				return dialog.isVisible();
			},
			{ timeout: 15_000 },
		)
		.toBe(true);
	await expect(dialog).toBeVisible();
	await expect(page.getByTestId("browser-open-confirm")).toHaveCount(0);
	await page.getByTestId("browser-open-cancel").click();
	await expect(page.getByTestId("browser-open-dialog")).toHaveCount(0);

	let popped = false;
	page.on("popup", () => {
		popped = true;
	});
	const https = {
		...javascript,
		requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		url: "https://example.com/login?code=secret",
	};
	await expect
		.poll(
			async () => {
				await pushEvent(student.workspaceId, project.slug, https);
				return dialog.isVisible();
			},
			{ timeout: 15_000 },
		)
		.toBe(true);
	await expect(page.getByTestId("browser-open-origin")).toHaveText(
		"https://example.com",
	);
	expect(popped).toBe(false);
	const popupPromise = page.waitForEvent("popup");
	await page.getByTestId("browser-open-confirm").click();
	const popup = await popupPromise;
	expect(popped).toBe(true);
	expect(popup.url()).toContain("https://example.com/");
});

test("the New menu offers each agent's GUI and TUI, and Codex (GUI) opens a Codex chat", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Four launchers" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });
	await page.getByTestId("launcher").click();
	const menu = page.getByRole("menu", { name: "New tab" });
	await expect(menu.getByRole("menuitem")).toHaveText([
		/Terminal/,
		"Claude Code (GUI)",
		"Claude Code (TUI)",
		"Codex (GUI)",
		"Codex (TUI)",
		"Preview",
	]);
	const posted = page.waitForRequest(
		(request) => request.method() === "POST" && request.url().includes("/terminals"),
	);
	await page.getByTestId("launcher-codex-gui").click();
	expect((await posted).postDataJSON()).toEqual({
		projectId: project.id,
		kind: "chat",
		agent: "codex",
	});
	await expect(page.getByRole("tab", { name: /Codex \(GUI\)/ })).toBeVisible();
});

test("Codex (TUI) starts a Codex terminal, and Codex (GUI) a chat that names Codex", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Codex launch" });
	await page.goto(workspacePath(student.workspaceId, project.id));
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });

	const posted = page.waitForRequest(
		(request) => request.method() === "POST" && request.url().includes("/terminals"),
	);
	await page.getByTestId("launcher").click();
	await page.getByTestId("launcher-codex").click();
	// A terminal runs the program with no kind, and no command of the page's own.
	const body = (await posted).postDataJSON();
	expect(body).toEqual({ projectId: project.id, agent: "codex" });
	await expect(page.getByRole("tab", { name: /Codex \(TUI\)/ })).toBeVisible();
	await expect(page.locator('[data-testid^="chat-view-"]')).toHaveCount(0);

	await page.getByTestId("launcher").click();
	await page.getByTestId("launcher-codex-gui").click();
	await expect(page.getByRole("tab", { name: /Codex \(GUI\)/ })).toBeVisible();
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(2);
	const chat = page.locator('[data-testid^="chat-view-"]');
	await expect(chat).toBeVisible({ timeout: 15_000 });
	await expect(chat.getByTestId("chat-composer-input")).toHaveAttribute(
		"aria-label",
		"Message Codex",
	);
	await expect(page.getByRole("region", { name: /^Chat: / })).toBeVisible();
});

for (const colorScheme of ["dark", "light"] as const) {
	test(`the New menu reads well and each agent launcher is a menu item (${colorScheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme });
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Menu look" });
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });
		await page.getByTestId("launcher").click();
		const menu = page.getByRole("menu", { name: "New tab" });
		for (const name of [
			"Claude Code (GUI)",
			"Claude Code (TUI)",
			"Codex (GUI)",
			"Codex (TUI)",
		]) {
			await expect(menu.getByRole("menuitem", { name })).toBeVisible();
		}
		await expectNoViolations(page, '[role="menu"]');
	});
}

test("the Traditional profile hides all four agent launchers", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await join((await newCourse("traditional")).id, student.userId, "student");
	const project = await createProject(student.workspaceId, { name: "No agents" });
	const settings = page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/me/settings",
	);
	await page.goto(workspacePath(student.workspaceId, project.id));
	await settings;
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });
	await page.getByTestId("launcher").click();
	const menu = page.getByRole("menu", { name: "New tab" });
	await expect(menu.getByRole("menuitem")).toHaveText([/Terminal/, "Preview"]);
	for (const testId of [
		"launcher-claude-gui",
		"launcher-claude",
		"launcher-codex-gui",
		"launcher-codex",
	]) {
		await expect(page.getByTestId(testId)).toHaveCount(0);
	}
});
