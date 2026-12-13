import { expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	query,
	readSeededFile,
	seedFile,
	seedGit,
	type TestProject,
	toast,
	workspacePath,
} from "./helpers";

/**
 * The file tree pane: listing, hidden and generated files, create, rename,
 * delete, upload, download and opening a file as a tab (SPEC.md §8.4,
 * §11.2, §11.3).
 */
test.describe("file tree", () => {
	/** Seed a project with a small tree and open it. */
	async function openProject(
		page: Page,
		workspaceId: string,
		name: string,
	): Promise<TestProject> {
		const project = await createProject(workspaceId, { name });
		await seedFile(workspaceId, project.slug, "src/app.ts", "export const a = 1;\n");
		await seedFile(workspaceId, project.slug, "README.md", "# hello\n");
		await seedFile(workspaceId, project.slug, ".env", "SECRET=1\n");
		await seedFile(workspaceId, project.slug, "node_modules/x/index.js", "module\n");
		await page.goto(workspacePath(workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });
		return project;
	}

	function row(page: Page, path: string) {
		return page.getByTestId(`file-row-${path}`);
	}

	/** Hidden and generated names are on by default (SPEC.md §11.3). */
	test("shows generated and dotted names until Show hidden is turned off", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Hidden");

		await expect(row(page, "src")).toBeVisible();
		await expect(row(page, "README.md")).toBeVisible();
		await expect(row(page, ".env")).toBeVisible();
		await expect(row(page, "node_modules")).toBeVisible();

		await page.getByTestId("files-more").click();
		await page.getByText("Show hidden and generated files").click();
		await page.keyboard.press("Escape");

		// Hiding is only a view filter (SPEC.md §11.3).
		await expect(row(page, ".env")).toHaveCount(0);
		await expect(row(page, "node_modules")).toHaveCount(0);
	});

	/** An untracked file is marked once: a U and a muted name (SPEC.md §12.1). */
	test("draws an untracked file's name muted, not italic", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Untracked" });
		await seedFile(student.workspaceId, project.slug, "README.md", "# hello\n");
		await seedFile(student.workspaceId, project.slug, "new.ts", "x\n");
		await seedGit(student.workspaceId, project.slug, {
			status: {
				repo: true,
				branch: "main",
				detached: false,
				upstream: "origin/main",
				ahead: 0,
				behind: 0,
				conflicts: 0,
				entries: [{ path: "new.ts", x: "?", y: "?", unmerged: false }],
				ignored: [],
				truncated: false,
			},
		});
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });

		await expect(row(page, "new.ts")).toHaveAttribute("data-git", "untracked");
		const untracked = row(page, "new.ts").locator(".pk-tree-name");
		const tracked = row(page, "README.md").locator(".pk-tree-name");
		await expect(untracked).toHaveCSS("font-style", "normal");
		await expect(row(page, "new.ts").locator(".pk-git-letter")).toHaveText("U");
		const color = (el: Element) => getComputedStyle(el).color;
		expect(await untracked.evaluate(color)).not.toBe(await tracked.evaluate(color));
	});

	test("expanding a directory and clicking a file opens a file tab", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Opening");

		await expect(row(page, "src/app.ts")).toHaveCount(0);
		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();

		await row(page, "src/app.ts").click();

		const tab = page.getByTestId("tab-file:src/app.ts");
		await expect(tab).toBeVisible();
		await expect(tab).toContainText("app.ts");
		await expect(page.getByTestId("file-pane-src/app.ts")).toBeVisible();
	});

	test("creating, renaming and deleting a file from the pane", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Editing");

		await page.getByTestId("files-new").click();
		await page.getByTestId("files-new-file").click();
		await page.getByTestId("field-file-name").fill("notes.txt");
		await page.getByTestId("dialog-confirm").click();

		await expect(row(page, "notes.txt")).toBeVisible();
		expect(await readSeededFile(student.workspaceId, project.slug, "notes.txt")).toBe(
			"",
		);

		await page.getByTestId("file-menu-notes.txt").click();
		await page.getByTestId("row-rename").click();
		await page.getByTestId("field-file-name").fill("todo.txt");
		await page.getByTestId("dialog-confirm").click();

		await expect(row(page, "todo.txt")).toBeVisible();
		await expect(row(page, "notes.txt")).toHaveCount(0);

		await page.getByTestId("file-menu-todo.txt").click();
		await page.getByTestId("row-delete").click();
		await expect(page.getByTestId("dialog-delete-file")).toBeVisible();
		await page.getByTestId("dialog-confirm").click();

		await expect(row(page, "todo.txt")).toHaveCount(0);
	});

	test("creating a folder from the pane header", async ({ page, context }) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Folders");

		await page.getByTestId("files-new").click();
		await page.getByTestId("files-new-folder").click();
		await page.getByTestId("field-file-name").fill("docs");
		await page.getByTestId("dialog-confirm").click();

		await expect(row(page, "docs")).toBeVisible();
	});

	/** SPEC.md §11.2: an empty project can still get its first file. */
	test("creating the first file in an empty project from the header menu", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Empty" });
		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByText("No files yet")).toBeVisible({ timeout: 15_000 });

		await page.getByTestId("files-more").click();
		await page.getByTestId("files-more-new-file").click();
		await page.getByTestId("field-file-name").fill("first.txt");
		await page.getByTestId("dialog-confirm").click();

		await expect(row(page, "first.txt")).toBeVisible();
		expect(await readSeededFile(student.workspaceId, project.slug, "first.txt")).toBe(
			"",
		);
	});

	test("uploading a file puts it in the tree with its contents", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Uploads");

		await page.getByTestId("files-upload-input").setInputFiles({
			name: "upload.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("uploaded bytes\n"),
		});

		await expect(row(page, "upload.txt")).toBeVisible();
		expect(await readSeededFile(student.workspaceId, project.slug, "upload.txt")).toBe(
			"uploaded bytes\n",
		);
	});

	test("a file's Download item saves the file", async ({ page, context }) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Downloads");

		await page.getByTestId("file-menu-README.md").click();
		const downloadPromise = page.waitForEvent("download");
		await page.getByTestId("row-download-README.md").click();
		const download = await downloadPromise;

		expect(download.suggestedFilename()).toBe("README.md");
		expect(download.url()).toContain("/file?path=README.md&download=1");
	});

	test("a full tab strip still opens another file", async ({ page, context }) => {
		const student = await createStudent(context);
		const project = await createProject(student.workspaceId, { name: "Full" });
		await seedFile(student.workspaceId, project.slug, "README.md", "# hello\n");
		// SPEC.md §8.3: the strip shrinks and then scrolls; there is no cap.
		const tabs = Array.from({ length: 16 }, (_item, index) => ({
			id: `file:full-${index}.txt`,
			root: { type: "file", path: `full-${index}.txt` },
		}));
		await query("update projects set layout = $2 where id = $1", [
			project.id,
			JSON.stringify({ tabs }),
		]);

		await page.goto(workspacePath(student.workspaceId, project.id));
		await expect(page.getByTestId("file-tree")).toBeVisible({ timeout: 15_000 });
		// The saved layout arrives after the tree; clicking before it lands
		// would not be opening onto a full strip at all.
		await expect(page.getByTestId("tab-file:full-15.txt")).toBeAttached();

		await row(page, "README.md").click();

		await expect(page.getByTestId("tab-file:README.md")).toBeAttached();
		await expect(
			toast(page, "Too many tabs are open. Close one to open another."),
		).toHaveCount(0);
	});

	test("dragging a file onto the project root moves it there", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Dragging");

		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();

		// The browser needs a few pixels of movement before a drag starts.
		const source = await row(page, "src/app.ts").boundingBox();
		const target = await page.getByTestId("file-tree-root-drop").boundingBox();
		if (!source || !target) throw new Error("the drag needs both boxes");
		await page.mouse.move(source.x + 20, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(source.x + 30, source.y + source.height / 2, { steps: 5 });
		await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {
			steps: 10,
		});
		await page.mouse.up();

		await expect(row(page, "app.ts")).toBeVisible();
		await expect(row(page, "src/app.ts")).toHaveCount(0);
		expect(await readSeededFile(student.workspaceId, project.slug, "app.ts")).toBe(
			"export const a = 1;\n",
		);
	});

	test("dragging a file onto a folder moves it into the folder", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Dragfolder");

		const source = await row(page, "README.md").boundingBox();
		const folder = row(page, "src").locator(":scope > .pk-tree-row");
		const target = await folder.boundingBox();
		if (!source || !target) throw new Error("the drag needs both boxes");
		await page.mouse.move(source.x + 20, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(source.x + 30, source.y + source.height / 2, { steps: 5 });
		await page.mouse.move(target.x + 40, target.y + target.height / 2, { steps: 10 });
		await expect(folder).toHaveClass(/is-drop-target/);
		await page.mouse.up();

		await expect(row(page, "README.md")).toHaveCount(0);
		await row(page, "src").click();
		await expect(row(page, "src/README.md")).toBeVisible();
		expect(
			await readSeededFile(student.workspaceId, project.slug, "src/README.md"),
		).toBe("# hello\n");
	});

	/** The drag is visible, and the empty pane is a root target. */
	test("a drag marks what it carries and drops on the empty pane", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Dragvisible");

		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();

		const source = await row(page, "src/app.ts").boundingBox();
		const target = await page.getByTestId("file-tree-space-drop").boundingBox();
		if (!source || !target) throw new Error("the drag needs both boxes");
		await page.mouse.move(source.x + 20, source.y + source.height / 2);
		await page.mouse.down();
		await page.mouse.move(source.x + 30, source.y + source.height / 2, { steps: 5 });

		// The browser draws the row under the pointer; the row itself is marked.
		const dragging = row(page, "src/app.ts").locator(":scope > .pk-tree-row");
		await expect(dragging).toHaveAttribute("data-dragging", "true");

		await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {
			steps: 10,
		});
		await expect(page.getByTestId("file-tree-space-drop")).toHaveAttribute(
			"data-drop-over",
			"true",
		);
		await page.mouse.up();

		await expect(row(page, "app.ts")).toBeVisible();
		await expect(page.locator("[data-dragging]")).toHaveCount(0);
		await expect(row(page, "src/app.ts")).toHaveCount(0);
		expect(await readSeededFile(student.workspaceId, project.slug, "app.ts")).toBe(
			"export const a = 1;\n",
		);
	});

	/** SPEC.md §11.2: a folder's menu uploads into that folder. */
	test("uploading from a folder's menu puts the file in that folder", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Folder pick");
		// An upload does not open the folder, so open it to see the new row.
		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();

		await page.getByTestId("file-menu-src").click();
		await page.getByTestId("row-upload").click();
		await page.getByTestId("files-upload-input").setInputFiles({
			name: "deep.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("in src\n"),
		});

		await expect(row(page, "src/deep.txt")).toBeVisible();
		expect(
			await readSeededFile(student.workspaceId, project.slug, "src/deep.txt"),
		).toBe("in src\n");
	});

	/** SPEC.md §11.2: files dropped from the desktop land in the folder under them, else the root. */
	test("dropping files uploads them into the folder or the project root", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Dropped");
		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();
		const transfer = (name: string) =>
			page.evaluateHandle((fileName) => {
				const data = new DataTransfer();
				data.items.add(new File([`${fileName}\n`], fileName, { type: "text/plain" }));
				return data;
			}, name);

		const inFolder = await transfer("into-src.txt");
		const folder = row(page, "src").locator(".pk-tree-row").first();
		await folder.dispatchEvent("dragenter", { dataTransfer: inFolder });
		await folder.dispatchEvent("dragover", { dataTransfer: inFolder });
		await folder.dispatchEvent("drop", { dataTransfer: inFolder });
		await expect(row(page, "src/into-src.txt")).toBeVisible();
		expect(
			await readSeededFile(student.workspaceId, project.slug, "src/into-src.txt"),
		).toBe("into-src.txt\n");

		const atRoot = await transfer("at-root.txt");
		const body = page.getByTestId("file-tree-body");
		await body.dispatchEvent("dragenter", { dataTransfer: atRoot });
		await body.dispatchEvent("drop", { dataTransfer: atRoot });
		await expect(row(page, "at-root.txt")).toBeVisible();
		expect(await readSeededFile(student.workspaceId, project.slug, "at-root.txt")).toBe(
			"at-root.txt\n",
		);
		await expect(body).not.toHaveAttribute("data-upload-root", "true");
	});

	test("an upload onto an existing name says so and offers to replace", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Clashing");

		await page.getByTestId("files-upload-input").setInputFiles({
			name: "README.md",
			mimeType: "text/plain",
			buffer: Buffer.from("# replaced\n"),
		});

		await expect(
			toast(page, "Something with that name already exists here"),
		).toBeVisible();
		expect(await readSeededFile(student.workspaceId, project.slug, "README.md")).toBe(
			"# hello\n",
		);

		await page.getByTestId("upload-replace").click();

		await expect
			.poll(async () => readSeededFile(student.workspaceId, project.slug, "README.md"))
			.toBe("# replaced\n");
		// Choosing Replace answers the question: the toast closes and offers it no more.
		await expect(page.getByTestId("upload-replace")).toHaveCount(0);
		await expect(
			toast(page, "Something with that name already exists here"),
		).toHaveCount(0);
	});

	/** SPEC.md §11.2: several rows at once. */
	test("Shift-click selects a run of files and deletes them together", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const project = await openProject(page, student.workspaceId, "Selecting");
		await seedFile(student.workspaceId, project.slug, "a.txt", "a\n");
		await seedFile(student.workspaceId, project.slug, "b.txt", "b\n");
		await seedFile(student.workspaceId, project.slug, "c.txt", "c\n");
		await expect(row(page, "c.txt")).toBeVisible({ timeout: 15_000 });

		await row(page, "a.txt").click();
		await row(page, "c.txt").click({ modifiers: ["Shift"] });

		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			await expect(row(page, name)).toHaveAttribute("data-selected", "true");
		}

		await page.getByTestId("file-menu-b.txt").click();
		await page.getByTestId("row-delete").click();

		const dialog = page.getByTestId("dialog-delete-file");
		await expect(dialog).toContainText("Delete 3 items");
		await expect(dialog).toContainText("a.txt, b.txt, c.txt");
		await page.getByTestId("dialog-confirm").click();

		for (const name of ["a.txt", "b.txt", "c.txt"]) {
			await expect(row(page, name)).toHaveCount(0);
		}
		// The rest of the project is untouched.
		await expect(row(page, "README.md")).toBeVisible();
	});

	/**
	 * SPEC.md §11.2: a delete or move that fails part-way keeps only what is left in
	 * its dialog, so confirming again tries the rest instead of the finished files.
	 */
	async function selectThreeFiles(
		page: Page,
		student: { workspaceId: string },
		name: string,
	) {
		const project = await openProject(page, student.workspaceId, name);
		for (const file of ["a.txt", "b.txt", "c.txt"]) {
			await seedFile(student.workspaceId, project.slug, file, `${file}\n`);
		}
		await expect(row(page, "c.txt")).toBeVisible({ timeout: 15_000 });
		await row(page, "a.txt").click();
		await row(page, "c.txt").click({ modifiers: ["Shift"] });
		await expect(row(page, "c.txt")).toHaveAttribute("data-selected", "true");
		await page.getByTestId("file-menu-b.txt").click();
		return project;
	}

	/** Fail the second request that matches, once, and let every other one through. */
	async function failSecondRequest(page: Page, pattern: string, method: string) {
		let seen = 0;
		await page.route(pattern, (route) => {
			if (route.request().method() !== method) return route.fallback();
			seen += 1;
			if (seen !== 2) return route.fallback();
			return route.fulfill({
				status: 500,
				contentType: "application/json",
				body: JSON.stringify({ error: { code: "INTERNAL", message: "no" } }),
			});
		});
	}

	test("a multi-file delete that fails part-way finishes on the second try", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await selectThreeFiles(page, student, "Delete retry");
		await failSecondRequest(page, "**/file?path=*", "DELETE");
		await page.getByTestId("row-delete").click();

		const dialog = page.getByTestId("dialog-delete-file");
		await expect(dialog).toContainText("Delete 3 items");
		await page.getByTestId("dialog-confirm").click();

		// a.txt went; b.txt failed, so the dialog now holds b.txt and c.txt.
		await expect(row(page, "a.txt")).toHaveCount(0);
		await expect(toast(page, "That did not work")).toBeVisible();
		await expect(dialog).toContainText("Delete 2 items");
		await expect(dialog).toContainText("b.txt, c.txt");

		await page.getByTestId("dialog-confirm").click();
		await expect(dialog).toHaveCount(0);
		await expect(row(page, "b.txt")).toHaveCount(0);
		await expect(row(page, "c.txt")).toHaveCount(0);
	});

	test("a multi-file move that fails part-way finishes on the second try", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await selectThreeFiles(page, student, "Move retry");
		await failSecondRequest(page, "**/move", "POST");
		await page.getByTestId("row-move").click();

		const dialog = page.getByTestId("dialog-move-file");
		await expect(dialog).toContainText("Move 3 items");
		await dialog.getByTestId("move-folder-src").click();
		await dialog.getByTestId("dialog-confirm").click();

		await expect(row(page, "a.txt")).toHaveCount(0);
		await expect(toast(page, "That did not work")).toBeVisible();
		await expect(dialog).toContainText("Move 2 items");

		await dialog.getByTestId("dialog-confirm").click();
		await expect(dialog).toHaveCount(0);
		await expect(row(page, "b.txt")).toHaveCount(0);
		await expect(row(page, "c.txt")).toHaveCount(0);
		await expect(row(page, "src/c.txt")).toBeVisible();
	});

	/** The icon says what kind of file the row holds. */
	test("a markdown file and a TypeScript file get different icons", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Icons");
		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();

		await expect(
			row(page, "README.md").locator("[data-icon^=file]").first(),
		).toHaveAttribute("data-icon", "file-markdown");
		await expect(
			row(page, "src/app.ts").locator("[data-icon^=file]").first(),
		).toHaveAttribute("data-icon", "file-typescript");
	});

	/** An upload dragged over the pane says where it will land. */
	test("dragging a file over the pane highlights the project root", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Dropping");

		const body = page.getByTestId("file-tree-body");
		await expect(body).not.toHaveAttribute("data-upload-root", "true");

		const transfer = await page.evaluateHandle(() => {
			const data = new DataTransfer();
			data.items.add(new File(["hello"], "dropped.txt", { type: "text/plain" }));
			return data;
		});
		await body.dispatchEvent("dragenter", { dataTransfer: transfer });

		await expect(body).toHaveAttribute("data-upload-root", "true");
		await expect(page.getByTestId("file-tree-root-hint")).toContainText(
			"Drop to upload to Dropping",
		);

		// Crossing a top-level file row must not drop the target.
		const file = row(page, "README.md");
		await file.dispatchEvent("dragenter", { dataTransfer: transfer });
		await file.dispatchEvent("dragover", { dataTransfer: transfer });
		await body.dispatchEvent("dragleave", { dataTransfer: transfer });
		await expect(body).toHaveAttribute("data-upload-root", "true");
		await expect(page.getByTestId("file-tree-root-hint")).toBeVisible();
	});

	/** The name field is ready to type into. */
	test("the New file dialog takes typing straight away", async ({ page, context }) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Typing");

		await page.getByTestId("files-new").click();
		await page.getByTestId("files-new-file").click();
		await expect(page.getByTestId("field-file-name")).toBeFocused();

		await page.keyboard.type("straight.txt");
		await expect(page.getByTestId("field-file-name")).toHaveValue("straight.txt");

		await page.getByTestId("dialog-confirm").click();
		await expect(row(page, "straight.txt")).toBeVisible();
	});

	test("deleting a directory says what goes with it", async ({ page, context }) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Deleting");

		await page.getByTestId("file-menu-src").click();
		await page.getByTestId("row-delete").click();

		await expect(page.getByTestId("dialog-delete-file")).toContainText(
			"src and everything inside it is removed. This cannot be undone.",
		);

		await page.getByTestId("dialog-confirm").click();
		await expect(row(page, "src")).toHaveCount(0);
	});

	/** A folder takes its children, so selecting both must not error. */
	test("deleting a folder and a file inside it deletes once, without an error", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Nested");

		await row(page, "src").click();
		await expect(row(page, "src/app.ts")).toBeVisible();
		await row(page, "src/app.ts").click({ modifiers: ["Control"] });
		await expect(row(page, "src/app.ts")).toHaveAttribute("data-selected", "true");

		await page.getByTestId("file-menu-src").click();
		await page.getByTestId("row-delete").click();

		const dialog = page.getByTestId("dialog-delete-file");
		await expect(dialog).toContainText("Delete src");
		await page.getByTestId("dialog-confirm").click();

		await expect(row(page, "src")).toHaveCount(0);
		await expect(page.locator(".pk-toast")).toHaveCount(0);
		await expect(row(page, "README.md")).toBeVisible();
	});

	/** The tree's selection is the same neutral tone, never green. */
	test("the selected file row is picked out in a neutral tone", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		await openProject(page, student.workspaceId, "Selection tone");
		await expect(row(page, "README.md")).toBeVisible({ timeout: 15_000 });

		await row(page, "README.md").click();
		await expect(row(page, "README.md")).toHaveAttribute("data-selected", "true");

		const face = (path: string) => row(page, path).locator(".pk-tree-row");
		const selected = await face("README.md").evaluate(
			(element) => getComputedStyle(element).backgroundColor,
		);
		const other = await face("src").evaluate(
			(element) => getComputedStyle(element).backgroundColor,
		);
		expect(selected).not.toBe(other);
		const [red, green, blue] = (selected.match(/\d+/g) ?? []).map(Number);
		expect(red).toBeGreaterThanOrEqual(green);
		expect(green).toBeGreaterThanOrEqual(blue);
	});
});
