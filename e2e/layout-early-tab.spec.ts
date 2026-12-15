import { expect, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	query,
	seedFile,
	workspacePath,
} from "./helpers";

/**
 * A tab the student opens before the saved layout has arrived is kept: the
 * saved tabs load, and the new tab is added back after them, still shown
 * (SPEC.md §7.5, §9.3).
 */
test("a tab opened before the saved layout arrives survives it", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const project = await createProject(student.workspaceId, { name: "Early" });
	await seedFile(student.workspaceId, project.slug, "saved.txt", "saved\n");
	await seedFile(student.workspaceId, project.slug, "early.txt", "early\n");
	// A saved version above 0, so a save sent before the read would be refused.
	await query("update projects set layout = $2, layout_version = 5 where id = $1", [
		project.id,
		JSON.stringify({
			tabs: [{ id: "file:saved.txt", root: { type: "file", path: "saved.txt" } }],
		}),
	]);

	// Hold every read of the saved layout until the early tab is open. The
	// development build mounts twice, so the page reads it more than once.
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let reads = 0;
	let savesBeforeRelease = 0;
	let released = false;
	await page.route("**/layout", async (route) => {
		if (route.request().method() === "GET") {
			reads += 1;
			await held;
		} else if (!released) {
			savesBeforeRelease += 1;
		}
		await route.fallback();
	});

	await page.goto(workspacePath(student.workspaceId, project.id));
	await page.getByTestId("file-row-early.txt").click({ timeout: 15_000 });
	const strip = page.getByRole("tablist", { name: /Open tabs/ });
	await expect(strip.getByTestId("tab-file:early.txt")).toBeVisible();
	expect(reads).toBeGreaterThan(0);
	// Wait out the save delay (one second), so a save that did not wait for the
	// read would be sent now.
	await page.waitForTimeout(2_000);
	expect(savesBeforeRelease).toBe(0);
	released = true;
	release();

	await expect(strip.getByTestId("tab-file:saved.txt")).toBeVisible({
		timeout: 15_000,
	});
	await expect(strip.getByTestId("tab-file:early.txt")).toHaveAttribute(
		"aria-selected",
		"true",
	);
	await expect(page.getByTestId("file-pane-early.txt")).toBeVisible();

	// Both tabs are saved, so a reload brings both back.
	await expect
		.poll(
			async () => {
				const rows = await query<{ layout: unknown }>(
					"select layout from projects where id = $1",
					[project.id],
				);
				return JSON.stringify(rows[0]?.layout ?? null);
			},
			{ timeout: 15_000 },
		)
		.toContain("early.txt");
	await page.unroute("**/layout");
	await page.reload();
	await expect(strip.getByTestId("tab-file:saved.txt")).toBeVisible({
		timeout: 15_000,
	});
	await expect(strip.getByTestId("tab-file:early.txt")).toBeVisible();
});
