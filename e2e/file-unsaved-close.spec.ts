/**
 * Closing never drops edits that are not on disk without asking (SPEC.md
 * §7.5, §8.3, §13.3): not from a file pane's menu, and not after a save
 * failed or met someone else's change, which leave the text in the editor.
 * Auto-save is off throughout, so nothing writes the edits on the way out.
 */
import { expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	expectConnected,
	expectNoViolations,
	newTerminal,
	openFileTab,
	query,
	readSeededFile,
	seedFile,
	type TestStudent,
	terminalIds,
	workspacePath,
	workTabs,
} from "./helpers";
import { WEB_ORIGIN } from "./ports";

const PATH = "src/app.ts";
const FILE_PANE = `file:${PATH}`;
const CONTENT = "const answer = 42;\n";
const OTHER = "src/other.ts";
const OTHER_CONTENT = "export {};\n";

test.describe("closing a file with edits not on disk", () => {
	// Monaco is a large chunk the dev server transforms on first use.
	test.describe.configure({ timeout: 90_000 });

	function lines(page: Page) {
		return page.getByTestId(`editor-${PATH}`).locator(".view-lines");
	}

	function status(page: Page) {
		return page.getByTestId(`file-status-${PATH}`);
	}

	/** A file open in a split beside a terminal, auto-save off; returns the tab's id. */
	async function fileBesideTerminal(
		page: Page,
		student: TestStudent,
		name: string,
	): Promise<{ slug: string; tabId: string }> {
		const res = await page.request.put("/me/settings", {
			data: { autoSave: false },
			headers: { origin: WEB_ORIGIN },
		});
		expect(res.status()).toBe(200);
		const project = await openFileTab(page, student, name, PATH, CONTENT);
		await expect(lines(page)).toContainText("const answer = 42;", { timeout: 60_000 });
		await newTerminal(page);
		await expect
			.poll(async () => (await terminalIds(student.workspaceId, project.id)).length)
			.toBe(1);
		const [tabId] = await terminalIds(student.workspaceId, project.id);
		if (!tabId) throw new Error("the terminal row was not created");
		await expectConnected(page, tabId);

		await page.getByTestId(`tab-${FILE_PANE}`).click();
		await page.getByTestId(`file-frame-actions-${PATH}`).focus();
		await page.keyboard.press("Enter");
		const moveInto = page.getByRole("menuitem", { name: "Move into" });
		await expect(moveInto).toBeVisible();
		await moveInto.focus();
		await page.keyboard.press("ArrowRight");
		await expect(
			page
				.getByRole("menu", { name: "Move into" })
				.getByTestId(`file-frame-move-into-${tabId}`),
		).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(page.getByTestId(`file-frame-${PATH}`)).toBeVisible();
		await expect(workTabs(page).getByRole("tab")).toHaveCount(1);
		return { slug: project.slug, tabId };
	}

	async function typeEdit(page: Page, text: string) {
		await lines(page).click();
		await page.keyboard.press("Control+Home");
		await page.keyboard.press("End");
		await page.keyboard.type(text);
		await expect(status(page)).toHaveText("Unsaved");
	}

	async function closeFromMenu(page: Page) {
		await page.getByTestId(`file-frame-actions-${PATH}`).click();
		await page.getByTestId("file-frame-close").click();
	}

	test("closing an unsaved file from its menu asks first", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const { slug, tabId } = await fileBesideTerminal(page, student, "Pane unsaved");
		await typeEdit(page, " // unsaved");

		await closeFromMenu(page);
		const dialog = page.getByRole("alertdialog", { name: "Close this file?" });
		await expect(dialog).toContainText(
			"app.ts has changes that are not saved. Closing the file discards them.",
		);
		for (const colorScheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme });
			await expectNoViolations(page);
		}
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(dialog).toHaveCount(0);
		await expect(page.getByTestId(`file-frame-${PATH}`)).toBeVisible();
		await expect(lines(page)).toContainText("// unsaved");
		await expect(page.getByTestId(`tab-${tabId}-dirty`)).toBeVisible();
		// Cancel puts the keyboard back on the pane's actions button (SPEC.md §25.8).
		await expect(page.getByTestId(`file-frame-actions-${PATH}`)).toBeFocused();

		// Escape is the same as Cancel.
		await closeFromMenu(page);
		await expect(dialog).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(dialog).toHaveCount(0);
		await expect(lines(page)).toContainText("// unsaved");
		await expect(page.getByTestId(`file-frame-actions-${PATH}`)).toBeFocused();

		await closeFromMenu(page);
		await dialog.getByRole("button", { name: "Close file" }).click();
		await expect(page.getByTestId(`file-frame-${PATH}`)).toHaveCount(0);
		await expect(dialog).toHaveCount(0);
		// Only the file went; the terminal beside it stays and takes the keyboard.
		await expect(page.getByTestId(`terminal-leaf-${tabId}`)).toBeVisible();
		await expect(
			page.getByTestId(`terminal-pane-${tabId}`).locator(".xterm-helper-textarea"),
		).toBeFocused();
		expect(await readSeededFile(student.workspaceId, slug, PATH)).toBe(CONTENT);
	});

	/** Two files side by side in one tab, auto-save off, the first one active. */
	async function twoFiles(page: Page, student: TestStudent, name: string) {
		const res = await page.request.put("/me/settings", {
			data: { autoSave: false },
			headers: { origin: WEB_ORIGIN },
		});
		expect(res.status()).toBe(200);
		const project = await createProject(student.workspaceId, { name });
		await seedFile(student.workspaceId, project.slug, PATH, CONTENT);
		await seedFile(student.workspaceId, project.slug, OTHER, OTHER_CONTENT);
		await query("update projects set layout = $2 where id = $1", [
			project.id,
			JSON.stringify({
				tabs: [
					{
						id: "files",
						root: {
							type: "split",
							direction: "row",
							sizes: [50, 50],
							children: [
								{ type: "file", path: PATH },
								{ type: "file", path: OTHER },
							],
						},
					},
				],
			}),
		]);
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(lines(page)).toContainText("const answer = 42;", { timeout: 60_000 });
		await expect(
			page.getByTestId(`editor-${OTHER}`).locator(".view-lines"),
		).toContainText("export {};", { timeout: 60_000 });
	}

	test("closing an unsaved file beside another file puts the keyboard in that file's editor", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await twoFiles(page, student, "Beside a file");
		await typeEdit(page, " // unsaved");

		await closeFromMenu(page);
		await page
			.getByRole("alertdialog", { name: "Close this file?" })
			.getByRole("button", { name: "Close file" })
			.click();
		await expect(page.getByTestId(`file-frame-${PATH}`)).toHaveCount(0);
		await expect(
			page
				.getByTestId(`file-frame-${OTHER}`)
				.locator(
					".monaco-editor .native-edit-context, .monaco-editor textarea.inputarea",
				),
		).toBeFocused();
	});

	test("closing an unsaved file that is alone puts the keyboard on the New tab button", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await page.request.put("/me/settings", {
			data: { autoSave: false },
			headers: { origin: WEB_ORIGIN },
		});
		await openFileTab(page, student, "Alone", PATH, CONTENT);
		await expect(lines(page)).toContainText("const answer = 42;", { timeout: 60_000 });
		await typeEdit(page, " // unsaved");

		await closeFromMenu(page);
		await page
			.getByRole("alertdialog", { name: "Close this file?" })
			.getByRole("button", { name: "Close file" })
			.click();
		await expect(page.getByTestId(`file-frame-${PATH}`)).toHaveCount(0);
		// No pane is left to take the keyboard, so it is not lost to the page body.
		await expect(page.getByTestId("launcher")).toBeFocused();
	});

	test("a saved file closes from its menu without asking", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await fileBesideTerminal(page, student, "Pane saved");
		await typeEdit(page, " // saved");
		await page.keyboard.press("Control+s");
		await expect(status(page)).toHaveText("Saved", { timeout: 15_000 });

		await closeFromMenu(page);
		await expect(page.getByTestId(`file-frame-${PATH}`)).toHaveCount(0);
		await expect(page.getByRole("alertdialog")).toHaveCount(0);
	});

	test("after a failed save the file stays unsaved and closing asks", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const { slug, tabId } = await fileBesideTerminal(page, student, "Failed save");
		await page.route("**/file?path=*", (route) =>
			route.request().method() === "PUT"
				? route.fulfill({
						status: 500,
						contentType: "application/json",
						body: JSON.stringify({ code: "internal", message: "The save failed." }),
					})
				: route.fallback(),
		);
		await typeEdit(page, " // failed");
		await page.keyboard.press("Control+s");
		await expect(status(page)).toHaveText("Save failed", { timeout: 15_000 });
		await expect(page.getByTestId(`tab-${tabId}-dirty`)).toBeVisible();

		await closeFromMenu(page);
		const fileDialog = page.getByRole("alertdialog", { name: "Close this file?" });
		await expect(fileDialog).toBeVisible();
		await fileDialog.getByRole("button", { name: "Cancel" }).click();
		await expect(fileDialog).toHaveCount(0);

		await page.getByTestId(`tab-${tabId}`).focus();
		await page.keyboard.press("Delete");
		const tabDialog = page.getByRole("alertdialog", { name: "Close this tab?" });
		await expect(tabDialog).toContainText("app.ts has changes that are not saved.");
		await tabDialog.getByRole("button", { name: "Cancel" }).click();
		await expect(lines(page)).toContainText("// failed");
		expect(await readSeededFile(student.workspaceId, slug, PATH)).toBe(CONTENT);
	});

	test("after a save meets someone else's change the file stays unsaved and closing asks", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const { tabId } = await fileBesideTerminal(page, student, "Conflicted save");
		// Another browser saves from the same version just before this save
		// reaches the server, so this one is refused.
		let otherTab = 0;
		await page.route("**/file?path=*", async (route) => {
			const request = route.request();
			if (request.method() !== "PUT" || otherTab !== 0) return route.fallback();
			const competing = await page.request.put(request.url(), {
				data: "const answer = 7; // other tab\n",
				headers: {
					origin: WEB_ORIGIN,
					"if-match": request.headers()["if-match"] ?? "",
					"content-type": "text/plain; charset=utf-8",
				},
			});
			otherTab = competing.status();
			return route.fallback();
		});
		await typeEdit(page, " // mine");
		await page.keyboard.press("Control+s");
		await expect(status(page)).toHaveText("Conflict", { timeout: 15_000 });
		expect(otherTab).toBe(200);
		await expect(page.getByTestId(`tab-${tabId}-dirty`)).toBeVisible();

		await closeFromMenu(page);
		const fileDialog = page.getByRole("alertdialog", { name: "Close this file?" });
		await expect(fileDialog).toBeVisible();
		await fileDialog.getByRole("button", { name: "Cancel" }).click();
		await expect(fileDialog).toHaveCount(0);

		await page.getByTestId(`tab-${tabId}`).focus();
		await page.keyboard.press("Delete");
		const tabDialog = page.getByRole("alertdialog", { name: "Close this tab?" });
		await expect(tabDialog).toContainText("app.ts has changes that are not saved.");
		await tabDialog.getByRole("button", { name: "Cancel" }).click();
		await expect(page.getByTestId(`conflict-editor-${PATH}`)).toContainText("// mine");
	});
});
