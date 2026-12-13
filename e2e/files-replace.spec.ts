import { expect, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	readSeededFile,
	seedFile,
	settledAxe,
	toast,
	WCAG_TAGS,
	workspacePath,
} from "./helpers";

/** A rename onto a taken file name asks before replacing it (SPEC.md §11.2). */
test.describe("replacing a file by rename", () => {
	test("asks, keeps the file on cancel, and replaces it on confirm", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Replace" });
		await seedFile(student.workspaceId, project.slug, "draft.md", "new\n");
		await seedFile(student.workspaceId, project.slug, "notes.md", "old\n");
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });

		async function renameDraft() {
			await page.getByTestId("file-menu-draft.md").click();
			await page.getByTestId("row-rename").click();
			await page.getByTestId("field-file-name").fill("notes.md");
			await page.getByTestId("dialog-confirm").click();
		}

		const confirm = page.getByTestId("dialog-replace-file");
		await renameDraft();
		await expect(confirm).toContainText("Replace notes.md?");
		await confirm.getByRole("button", { name: "Cancel" }).click();
		await expect(confirm).toHaveCount(0);
		await page.keyboard.press("Escape");
		expect(await readSeededFile(student.workspaceId, project.slug, "notes.md")).toBe(
			"old\n",
		);

		await renameDraft();
		// On a busy machine the move and the tree's refetch each take seconds,
		// so the tree is checked once the replacing move has answered.
		const replaced = page.waitForResponse(
			(response) =>
				response.request().method() === "POST" &&
				new URL(response.url()).pathname.endsWith("/move") &&
				response.status() === 204,
		);
		await confirm.getByTestId("dialog-confirm").click();
		await replaced;
		await expect(page.getByTestId("file-row-draft.md")).toHaveCount(0);
		await expect(page.getByTestId("file-row-notes.md")).toBeVisible();
		expect(await readSeededFile(student.workspaceId, project.slug, "notes.md")).toBe(
			"new\n",
		);
	});

	/** SPEC.md §25.8: the prompt passes axe, and Escape returns to the rename dialog. */
	test("the prompt is accessible and Escape goes back to the rename", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Keys" });
		await seedFile(student.workspaceId, project.slug, "draft.md", "new\n");
		await seedFile(student.workspaceId, project.slug, "notes.md", "old\n");
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });

		// Keyboard only: focus the row, open its menu, rename, submit.
		await page.getByTestId("file-row-draft.md").focus();
		await page.keyboard.press("Shift+F10");
		const renameItem = page.getByRole("menuitem", { name: "Rename…" });
		await expect(renameItem).toBeVisible();
		await renameItem.focus();
		await page.keyboard.press("Enter");
		const field = page.getByTestId("field-file-name");
		await expect(field).toBeFocused();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.type("notes.md");
		await page.keyboard.press("Enter");

		const confirm = page.getByTestId("dialog-replace-file");
		await expect(confirm).toContainText("Replace notes.md?");
		const results = await (await settledAxe(page))
			.withTags(WCAG_TAGS)
			.include("[data-testid=dialog-replace-file]")
			.analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);

		await page.keyboard.press("Escape");
		await expect(confirm).toHaveCount(0);
		const rename = page.getByTestId("dialog-file-name");
		await expect(rename).toBeVisible();
		// Focus comes back a task after the prompt closes, so wait for it.
		await expect
			.poll(() => rename.evaluate((dialog) => dialog.contains(document.activeElement)))
			.toBe(true);
		expect(await readSeededFile(student.workspaceId, project.slug, "notes.md")).toBe(
			"old\n",
		);
	});

	/** SPEC.md §11.2: only a file replaces a file, so a folder in the way is not offered. */
	test("a file renamed onto a folder's name fails without a prompt", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Folder" });
		await seedFile(student.workspaceId, project.slug, "draft.md", "new\n");
		await seedFile(student.workspaceId, project.slug, "docs/keep.md", "keep\n");
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });

		await page.getByTestId("file-menu-draft.md").click();
		await page.getByTestId("row-rename").click();
		await page.getByTestId("field-file-name").fill("docs");
		await page.getByTestId("dialog-confirm").click();

		await expect(
			page.getByText("Something with that name already exists here", { exact: true }),
		).toBeVisible();
		await expect(page.getByTestId("dialog-replace-file")).toHaveCount(0);
		await expect(page.getByTestId("file-row-draft.md")).toBeVisible();
	});
});

/** SPEC.md §25.8: when the Replace toast closes, focus goes to a control, never to the page body. */
test.describe("focus after the upload Replace toast", () => {
	async function openClash(
		page: import("@playwright/test").Page,
		context: import("@playwright/test").BrowserContext,
		name: string,
	) {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name });
		await seedFile(student.workspaceId, project.slug, "notes.md", "old\n");
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });
		return { student, project };
	}

	const clash = {
		name: "notes.md",
		mimeType: "text/plain",
		buffer: Buffer.from("new\n"),
	};

	test("goes back to the control that opened the upload", async ({ page, context }) => {
		const { student, project } = await openClash(page, context, "Replace Opener");

		// Keyboard only: open the menu, choose Upload files, pick the clashing file.
		const more = page.getByTestId("files-more");
		await more.focus();
		await page.keyboard.press("Enter");
		const chooser = page.waitForEvent("filechooser");
		await page.getByRole("menuitem", { name: "Upload files…" }).focus();
		await page.keyboard.press("Enter");
		await (await chooser).setFiles(clash);
		await expect(
			toast(page, "Something with that name already exists here"),
		).toBeVisible();

		await page.getByTestId("upload-replace").focus();
		await page.keyboard.press("Enter");
		await expect
			.poll(async () => readSeededFile(student.workspaceId, project.slug, "notes.md"))
			.toBe("new\n");
		await expect(page.getByTestId("upload-replace")).toHaveCount(0);
		await expect(more).toBeFocused();
	});

	test("goes to the replaced file's row when nothing opened the upload", async ({
		page,
		context,
	}) => {
		const { student, project } = await openClash(page, context, "Replace Drop");

		// Nothing had focus before the drop, so the replaced file's row is the fallback.
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		const data = await page.evaluateHandle(() => {
			const transfer = new DataTransfer();
			transfer.items.add(new File(["new\n"], "notes.md", { type: "text/plain" }));
			return transfer;
		});
		const body = page.getByTestId("file-tree-body");
		await body.dispatchEvent("dragenter", { dataTransfer: data });
		await body.dispatchEvent("drop", { dataTransfer: data });
		await expect(
			toast(page, "Something with that name already exists here"),
		).toBeVisible();

		await page.getByTestId("upload-replace").focus();
		await page.keyboard.press("Enter");
		await expect
			.poll(async () => readSeededFile(student.workspaceId, project.slug, "notes.md"))
			.toBe("new\n");
		await expect(page.getByTestId("file-row-notes.md")).toBeFocused();
	});

	/** Opens the upload picker from the menu button and picks the clashing file, keyboard only. */
	async function clashFromMenu(page: import("@playwright/test").Page) {
		const more = page.getByTestId("files-more");
		await more.focus();
		await page.keyboard.press("Enter");
		const chooser = page.waitForEvent("filechooser");
		await page.getByRole("menuitem", { name: "Upload files…" }).focus();
		await page.keyboard.press("Enter");
		await (await chooser).setFiles(clash);
		await expect(
			toast(page, "Something with that name already exists here"),
		).toBeVisible();
		return more;
	}

	test("Escape on the toast goes back to the control that opened the upload", async ({
		page,
		context,
	}) => {
		await openClash(page, context, "Replace Escape");
		const more = await clashFromMenu(page);

		// F8 reaches the toast stack and the first Tab lands on the toast itself.
		await page.keyboard.press("F8");
		await page.keyboard.press("Tab");
		await expect(
			toast(page, "Something with that name already exists here"),
		).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("upload-replace")).toHaveCount(0);
		await expect(more).toBeFocused();
	});

	test("the toast's close button goes back to the control that opened the upload", async ({
		page,
		context,
	}) => {
		await openClash(page, context, "Replace Close");
		const more = await clashFromMenu(page);

		const clashToast = toast(page, "Something with that name already exists here");
		await clashToast.getByRole("button", { name: "Dismiss" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByTestId("upload-replace")).toHaveCount(0);
		await expect(more).toBeFocused();
	});

	test("a mouse dismissal leaves focus where the person put it", async ({
		page,
		context,
	}) => {
		await openClash(page, context, "Replace Mouse");
		await clashFromMenu(page);

		const clashToast = toast(page, "Something with that name already exists here");
		// Focus moves to a control elsewhere before the toast is closed.
		const tree = page.getByTestId("file-row-notes.md");
		await tree.focus();
		await clashToast.getByRole("button", { name: "Dismiss" }).dispatchEvent("click");
		await expect(page.getByTestId("upload-replace")).toHaveCount(0);
		await expect(tree).toBeFocused();
	});
});
