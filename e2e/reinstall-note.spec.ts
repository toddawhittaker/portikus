import {
	type BrowserContext,
	chromium,
	expect,
	type Locator,
	type Page,
	test,
} from "@playwright/test";
import {
	createProject,
	createStudent,
	expectConnected,
	settledAxe,
	terminalIds,
	toast,
	WCAG_TAGS,
	workspacePath,
	workTabs,
} from "./helpers";
import { FAKE_AGENT_URL } from "./ports";

/**
 * The reinstall note after a rebuild (SPEC.md §22.3, ADR 0042). The fake
 * agent stands in for the agent's comparison of the apt list with the
 * running image; each test seeds what it would answer.
 */

async function seedNote(
	workspaceId: string,
	packages: string[],
	missing?: string[],
): Promise<void> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/reinstall-note`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ key: workspaceId, packages, missing }),
	});
	if (!response.ok)
		throw new Error(`the fake agent refused the note: ${response.status}`);
}

async function agentNote(
	workspaceId: string,
): Promise<{ packages: string[]; missing: string[] }> {
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/reinstall-note?key=${workspaceId}`,
	);
	return (await response.json()) as { packages: string[]; missing: string[] };
}

/**
 * The shell draws its prompt, which is the first output on the terminal's
 * socket. The real agent's tmux always draws when it attaches; the fake agent
 * stays silent until told, so each test says when.
 */
async function shellDrawsPrompt(terminalId: string): Promise<void> {
	await expect
		.poll(async () => {
			const response = await fetch(
				`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/attachments`,
			);
			return ((await response.json()) as { attachments: number }).attachments;
		})
		.toBeGreaterThan(0);
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/output`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ lines: ["student@workspace:~/projects/demo$ "] }),
		},
	);
	if (!response.ok) throw new Error(`could not draw the prompt: ${response.status}`);
}

/** The input frames the fake agent's terminal received, in order, as typed text. */
async function typedInto(terminalId: string): Promise<string[]> {
	const response = await fetch(`${FAKE_AGENT_URL}/__test/received`);
	const body = (await response.json()) as {
		received: { terminalId: string; text: string }[];
	};
	return body.received
		.filter((frame) => frame.terminalId === terminalId)
		.map((frame) => JSON.parse(frame.text) as { type: string; data?: string })
		.filter((frame) => frame.type === "input")
		.map((frame) => frame.data ?? "");
}

const LEAD =
	"Packages you had installed with sudo apt were removed when your workspace was rebuilt";

test("after a rebuild the student sees what to reinstall and can copy the line", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await seedNote(student.workspaceId, ["python3-venv", "htop"]);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);

	await page.goto(workspacePath(student.workspaceId));

	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	// One sentence that ends with the packages, each in code style.
	const title = notice.getByTestId("reinstall-title");
	await expect(title).toHaveText(`${LEAD}: python3-venv, htop.`);
	await expect(title.locator("code")).toHaveText(["python3-venv", "htop"]);
	// The always-mounted status region announces the same words (SPEC.md §25.8).
	await expect(page.getByTestId("reinstall-announce")).toHaveText(
		`${LEAD}: python3-venv, htop.`,
	);
	await expect(notice).toContainText("Reinstall them with:");
	const command = notice.getByTestId("reinstall-command");
	await expect(command).toHaveText("sudo apt install python3-venv htop");
	// The icon replaces the old text button.
	await expect(notice.getByRole("button", { name: "Copy command" })).toHaveCount(1);
	await expect(notice.getByText("Copy command", { exact: true })).toHaveCount(0);

	const copy = notice.getByRole("button", { name: "Copy command" });
	const reveal = notice.getByTestId("reinstall-copy-wrap");

	// Hidden until the pointer is over the command.
	await page.mouse.move(0, 0);
	await expect(reveal).toHaveCSS("opacity", "0");
	await command.hover();
	await expect(reveal).toHaveCSS("opacity", "1");

	for (const scheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme: scheme });
		await command.hover();
		await expect(reveal).toHaveCSS("opacity", "1");
		const results = await (await settledAxe(page))
			.include('[data-testid="reinstall-notice"]')
			.withTags(WCAG_TAGS)
			.analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
	}

	await copy.click();
	await expect(toast(page, "Command copied")).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"sudo apt install python3-venv htop",
	);
});

test("the copy icon shows on keyboard focus with a visible ring and copies on Enter", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await seedNote(student.workspaceId, ["htop"]);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });

	const copy = notice.getByRole("button", { name: "Copy command" });
	const reveal = notice.getByTestId("reinstall-copy-wrap");
	await page.mouse.move(0, 0);
	await expect(reveal).toHaveCSS("opacity", "0");

	for (const scheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme: scheme });
		await copy.focus();
		await page.keyboard.press("Shift+Tab");
		await page.keyboard.press("Tab");
		await expect(copy).toBeFocused();
		await expect(reveal).toHaveCSS("opacity", "1");
		await expect(copy).toHaveCSS("outline-style", "solid");
		const results = await (await settledAxe(page))
			.include('[data-testid="reinstall-notice"]')
			.withTags(WCAG_TAGS)
			.analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		await page.evaluate(() => (document.activeElement as HTMLElement).blur());
		await expect(reveal).toHaveCSS("opacity", "0");
	}

	await copy.focus();
	await page.keyboard.press("Enter");
	await expect(toast(page, "Command copied")).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"sudo apt install htop",
	);
});

test("one package reads as one sentence", async ({ page, context }) => {
	const student = await createStudent(context);
	await seedNote(student.workspaceId, ["file"]);
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await expect(notice.getByTestId("reinstall-title")).toHaveText(`${LEAD}: file.`);
	await expect(notice.getByTestId("reinstall-command")).toHaveText(
		"sudo apt install file",
	);
});

test("at 360 px wide the notice does not scroll sideways and the icon stays reachable", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await seedNote(student.workspaceId, [
		"python3-venv",
		"build-essential",
		"libssl-dev-with-a-very-long-name-that-has-no-break-points-at-all",
	]);
	await page.setViewportSize({ width: 360, height: 800 });
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });

	const fits = await notice.evaluate((node) => ({
		notice: node.scrollWidth <= node.clientWidth,
		page: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
	}));
	expect(fits).toEqual({ notice: true, page: true });

	const copy = notice.getByRole("button", { name: "Copy command" });
	const command = await notice.getByTestId("reinstall-command").boundingBox();
	await copy.focus();
	const icon = await copy.boundingBox();
	// The icon sits inside the command block.
	expect(icon && command && icon.x >= command.x).toBe(true);
	expect(icon && command && icon.x + icon.width <= command.x + command.width).toBe(
		true,
	);
	await expect(copy).toBeVisible();
});

test.describe("on a touch screen", () => {
	test.use({ hasTouch: true, isMobile: true });

	test("the copy icon is shown without any hover", async ({ page, context }) => {
		const student = await createStudent(context);
		await seedNote(student.workspaceId, ["htop"]);
		await page.goto(workspacePath(student.workspaceId));
		const notice = page.getByTestId("reinstall-notice");
		await expect(notice).toBeVisible({ timeout: 15_000 });
		await expect(notice.getByTestId("reinstall-copy-wrap")).toHaveCSS("opacity", "1");
	});
});

// A touchscreen laptop: a fine, hovering primary pointer (the trackpad) plus a
// coarse one (the screen). Playwright's hasTouch flips both, and test.use cannot
// set launch arguments inside a describe, so this test starts its own browser.
test("on a touchscreen laptop the copy icon is shown for a finger tap", async ({
	baseURL,
}) => {
	const browser = await chromium.launch({
		args: [
			"--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2",
		],
	});
	try {
		const context = await browser.newContext({ baseURL });
		const page = await context.newPage();
		const student = await createStudent(context);
		await seedNote(student.workspaceId, ["htop"]);
		await page.goto(workspacePath(student.workspaceId));
		const notice = page.getByTestId("reinstall-notice");
		await expect(notice).toBeVisible({ timeout: 15_000 });
		expect(
			await page.evaluate(() => ({
				fine: matchMedia("(pointer: fine)").matches,
				hover: matchMedia("(hover: hover)").matches,
				anyCoarse: matchMedia("(any-pointer: coarse)").matches,
			})),
		).toEqual({ fine: true, hover: true, anyCoarse: true });
		await expect(notice.getByTestId("reinstall-copy-wrap")).toHaveCSS("opacity", "1");
	} finally {
		await browser.close();
	}
});

test("dismissing the note asks the workspace and it stays gone after a reload", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await seedNote(student.workspaceId, ["htop"]);
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });

	await notice.getByRole("button", { name: "Dismiss the reinstall notice" }).click();

	await expect(notice).toHaveCount(0);
	await expect(page.getByRole("main", { name: "Work area" })).toBeFocused();
	expect((await agentNote(student.workspaceId)).packages).toEqual([]);
	await page.reload();
	await expect(page.getByTestId("workspace-state")).toHaveText("Running", {
		timeout: 15_000,
	});
	await expect(page.getByTestId("reinstall-notice")).toHaveCount(0);
});

test("with nothing removed there is no note", async ({ page, context }) => {
	const student = await createStudent(context);
	await page.goto(workspacePath(student.workspaceId));
	await expect(page.getByTestId("workspace-state")).toHaveText("Running", {
		timeout: 15_000,
	});
	await expect(page.getByTestId("reinstall-notice")).toHaveCount(0);
});

/**
 * The "Your workspace" dialog keeps the list after the notice is dismissed,
 * and both offer Run now (SPEC.md §22.3, §25.8). Dark mode is
 * checked first, as every visible change is.
 */

const SCREENSHOTS = process.env.PORTIKUS_E2E_SCREENSHOTS;

async function openDialog(page: Page): Promise<Locator> {
	await page.getByTestId("workspace-status").click();
	const dialog = page.getByTestId("dialog-workspace-status");
	await expect(dialog).toBeVisible();
	return dialog;
}

async function openProject(
	page: Page,
	context: BrowserContext,
	packages: string[],
	missing?: string[],
) {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "demo" });
	await seedNote(student.workspaceId, packages, missing);
	await page.goto(workspacePath(student.workspaceId, project.id));
	return { student, project };
}

test("after the notice is dismissed the dialog still lists the packages and the command", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student } = await openProject(page, context, ["python3-venv", "htop"]);
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await notice.getByRole("button", { name: "Dismiss the reinstall notice" }).click();
	await expect(notice).toHaveCount(0);

	let dialog = await openDialog(page);
	const list = dialog.getByTestId("reinstall-list");
	await expect(list).toBeVisible();
	await expect(
		list.getByRole("heading", { name: "Packages to reinstall" }),
	).toBeVisible();
	await expect(list.getByRole("listitem")).toHaveText(["python3-venv", "htop"]);
	await expect(list.getByTestId("reinstall-dialog-command")).toHaveText(
		"sudo apt install python3-venv htop",
	);
	// In the Rebuilds section, under its note.
	await expect(
		dialog.getByRole("region", { name: "Rebuilds" }).getByTestId("reinstall-list"),
	).toBeVisible();
	if (SCREENSHOTS) {
		await dialog.getByTestId("reinstall-dialog-command").hover();
		// Real time on purpose: the screenshot waits out the hover transition.
		await page.waitForTimeout(300);
		await page.screenshot({ path: `${SCREENSHOTS}/dialog-list-dark.png` });
	}

	// The notice stays gone and the workspace still holds the list.
	expect(await agentNote(student.workspaceId)).toEqual({
		packages: [],
		missing: ["python3-venv", "htop"],
	});

	for (const scheme of ["dark", "light"] as const) {
		await page.emulateMedia({ colorScheme: scheme });
		await list.getByTestId("reinstall-dialog-command").hover();
		const results = await (await settledAxe(page))
			.include('[data-testid="dialog-workspace-status"]')
			.withTags(WCAG_TAGS)
			.analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
	}

	// After a reload the notice does not return, and the dialog still has the list.
	await page.keyboard.press("Escape");
	await page.reload();
	await expect(page.getByTestId("workspace-state")).toHaveText("Running", {
		timeout: 15_000,
	});
	await expect(page.getByTestId("reinstall-notice")).toHaveCount(0);
	dialog = await openDialog(page);
	await expect(dialog.getByTestId("reinstall-list").getByRole("listitem")).toHaveText([
		"python3-venv",
		"htop",
	]);
});

test("the dialog's copy icon copies the command", async ({ page, context }) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await openProject(page, context, [], ["htop", "jq"]);
	const dialog = await openDialog(page);
	await dialog.getByTestId("reinstall-dialog-command").hover();
	await dialog.getByRole("button", { name: "Copy command" }).click();
	await expect(toast(page, "Command copied")).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"sudo apt install htop jq",
	);
});

test("with nothing to reinstall the dialog shows no list and no Run now", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await openProject(page, context, []);
	const dialog = await openDialog(page);
	await expect(dialog.getByTestId("rebuild-note")).toBeVisible();
	await expect(dialog.getByTestId("reinstall-list")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Run now" })).toHaveCount(0);
});

test("Run now in the notice opens a terminal that receives the line, and the lists empty", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student, project } = await openProject(page, context, [
		"python3-venv",
		"htop",
	]);
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	if (SCREENSHOTS) {
		await page.screenshot({ path: `${SCREENSHOTS}/notice-dark.png` });
	}
	await notice.getByRole("button", { name: "Run now" }).click();

	await expect(workTabs(page)).toContainText("Reinstall packages");
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(1);
	const [terminalId] = await terminalIds(student.workspaceId, project.id);
	if (!terminalId) throw new Error("no terminal was created");
	await expectConnected(page, terminalId);
	// Nothing is typed before the shell is attached and has drawn.
	expect(await typedInto(terminalId)).toEqual([]);
	await shellDrawsPrompt(terminalId);
	// The browser typed the same names with -y and Enter; no command went to the API.
	await expect
		.poll(() => typedInto(terminalId))
		.toEqual(["sudo apt install -y python3-venv htop\r"]);
	// The keyboard is in the new terminal.
	await expect(
		page.locator(`[data-testid=terminal-pane-${terminalId}] .xterm-helper-textarea`),
	).toBeFocused();
	if (SCREENSHOTS) {
		await page.screenshot({ path: `${SCREENSHOTS}/run-now-terminal-dark.png` });
	}

	// dpkg now shows the packages installed, and the next check empties the notice.
	expect(await agentNote(student.workspaceId)).toEqual({ packages: [], missing: [] });
	await expect(notice).toHaveCount(0, { timeout: 30_000 });
	const dialog = await openDialog(page);
	await expect(dialog.getByTestId("reinstall-list")).toHaveCount(0);
});

test("Run now in the dialog closes it, opens a terminal and types the line once", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student, project } = await openProject(page, context, [], ["htop", "jq"]);
	const dialog = await openDialog(page);
	await dialog.getByRole("button", { name: "Run now" }).click();

	await expect(page.getByTestId("dialog-workspace-status")).toHaveCount(0);
	await expect(workTabs(page)).toContainText("Reinstall packages");
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(1);
	const [terminalId] = await terminalIds(student.workspaceId, project.id);
	if (!terminalId) throw new Error("no terminal was created");
	await expectConnected(page, terminalId);
	await shellDrawsPrompt(terminalId);
	await expect
		.poll(() => typedInto(terminalId))
		.toEqual(["sudo apt install -y htop jq\r"]);
	await expect(
		page.locator(`[data-testid=terminal-pane-${terminalId}] .xterm-helper-textarea`),
	).toBeFocused();

	// A reload re-attaches the same terminal and types nothing more into it.
	await page.reload();
	await expectConnected(page, terminalId);
	await shellDrawsPrompt(terminalId);
	await expect(
		page.locator(`[data-testid=terminal-pane-${terminalId}] .xterm-rows`),
	).toContainText("student@workspace");
	// Real time on purpose: nothing more should be typed, so there is no event
	// to wait for; a wrongly typed command arrives within this.
	await page.waitForTimeout(500);
	expect(await typedInto(terminalId)).toEqual(["sudo apt install -y htop jq\r"]);
});

test("Run now can be reached and pressed with the keyboard alone", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student, project } = await openProject(page, context, ["htop"]);
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });

	// Tab order inside the notice: the copy icon, Run now, then Dismiss.
	const copy = notice.getByRole("button", { name: "Copy command" });
	const run = notice.getByRole("button", { name: "Run now" });
	await copy.focus();
	await page.keyboard.press("Tab");
	await expect(run).toBeFocused();
	await expect(run).toHaveCSS("outline-style", "solid");
	await page.keyboard.press("Tab");
	await expect(
		notice.getByRole("button", { name: "Dismiss the reinstall notice" }),
	).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await expect(run).toBeFocused();
	if (SCREENSHOTS) {
		await page.screenshot({ path: `${SCREENSHOTS}/run-now-focus-dark.png` });
	}
	await page.keyboard.press("Enter");

	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(1);
	const [terminalId] = await terminalIds(student.workspaceId, project.id);
	if (!terminalId) throw new Error("no terminal was created");
	await expectConnected(page, terminalId);
	await shellDrawsPrompt(terminalId);
	await expect
		.poll(() => typedInto(terminalId))
		.toEqual(["sudo apt install -y htop\r"]);
	await expect(
		page.locator(`[data-testid=terminal-pane-${terminalId}] .xterm-helper-textarea`),
	).toBeFocused();
});

test("the dialog's Run now works from the keyboard, opened and pressed with Space", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student, project } = await openProject(page, context, [], ["htop"]);
	await expect(page.getByTestId("workspace-state")).toHaveText("Running", {
		timeout: 15_000,
	});
	await page.getByTestId("workspace-status").focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByTestId("dialog-workspace-status");
	await expect(dialog).toBeVisible();
	const run = dialog.getByRole("button", { name: "Run now" });
	// Tab from the dialog's start reaches Run now, after the copy icon.
	for (let presses = 0; presses < 20; presses += 1) {
		await page.keyboard.press("Tab");
		if (await run.evaluate((node) => node === document.activeElement)) break;
	}
	await expect(run).toBeFocused();
	await expect(run).toHaveCSS("outline-style", "solid");
	await expect(dialog.getByTestId("reinstall-list").getByRole("listitem")).toHaveText([
		"htop",
	]);
	if (SCREENSHOTS) {
		await page.screenshot({ path: `${SCREENSHOTS}/dialog-run-focus-dark.png` });
	}
	await page.keyboard.press("Space");

	await expect(dialog).toHaveCount(0);
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(1);
	const [terminalId] = await terminalIds(student.workspaceId, project.id);
	if (!terminalId) throw new Error("no terminal was created");
	await expectConnected(page, terminalId);
	await shellDrawsPrompt(terminalId);
	await expect
		.poll(() => typedInto(terminalId))
		.toEqual(["sudo apt install -y htop\r"]);
});

test("a second press while the terminal is being made opens only one", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student, project } = await openProject(page, context, ["htop"]);
	const run = page
		.getByTestId("reinstall-notice")
		.getByRole("button", { name: "Run now" });
	await expect(run).toBeVisible({ timeout: 15_000 });
	await run.dblclick();
	await expect
		.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
		.toBe(1);
	// Real time on purpose: no second terminal should appear, so there is no
	// event to wait for; a second one made by the press lands within this.
	await page.waitForTimeout(500);
	expect(await terminalIds(student.workspaceId, project.id)).toHaveLength(1);
});

test("Run now keeps keyboard focus while its terminal is made, and after a failed create", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const { student, project } = await openProject(page, context, ["htop"]);
	const run = page
		.getByTestId("reinstall-notice")
		.getByRole("button", { name: "Run now" });
	await expect(run).toBeVisible({ timeout: 15_000 });
	let refuse: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		refuse = resolve;
	});
	await page.route(/\/terminals$/, async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		await held;
		await route.fulfill({
			status: 500,
			contentType: "application/json",
			body: JSON.stringify({ error: { code: "INTERNAL", message: "no" } }),
		});
	});
	await run.focus();
	await page.keyboard.press("Enter");
	// Busy: announced as unavailable, yet still the focused element.
	await expect(run).toHaveAttribute("aria-disabled", "true");
	await expect(run).not.toHaveAttribute("disabled");
	await expect(run).toBeFocused();
	await page.keyboard.press("Enter");
	refuse();
	await expect(run).not.toHaveAttribute("aria-disabled", "true");
	await expect(run).toBeFocused();
	expect(await terminalIds(student.workspaceId, project.id)).toHaveLength(0);
});

test("with no project open the notice offers the command but not Run now", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await createStudent(context);
	await seedNote(student.workspaceId, ["htop"]);
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await expect(notice.getByTestId("reinstall-command")).toBeVisible();
	await expect(notice.getByRole("button", { name: "Run now" })).toHaveCount(0);
});

test("at 360 px wide the notice and the dialog list do not scroll sideways", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 360, height: 800 });
	await openProject(page, context, [
		"python3-venv",
		"libssl-dev-with-a-very-long-name-that-has-no-break-points-at-all",
	]);
	const notice = page.getByTestId("reinstall-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await expect(notice.getByRole("button", { name: "Run now" })).toBeVisible();
	const fits = () =>
		page.evaluate(() => ({
			page:
				document.documentElement.scrollWidth <= document.documentElement.clientWidth,
		}));
	expect(await fits()).toEqual({ page: true });
	expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(
		true,
	);

	const dialog = await openDialog(page);
	await expect(dialog.getByTestId("reinstall-list")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Run now" })).toBeVisible();
	expect(
		await dialog.evaluate((node) => {
			const scroller = node.querySelector("[data-testid=reinstall-list]");
			return scroller ? scroller.scrollWidth <= scroller.clientWidth : false;
		}),
	).toBe(true);
	expect(await fits()).toEqual({ page: true });
	if (SCREENSHOTS) {
		await dialog.getByRole("button", { name: "Run now" }).scrollIntoViewIfNeeded();
		await page.screenshot({ path: `${SCREENSHOTS}/dialog-360-dark.png` });
	}
});
