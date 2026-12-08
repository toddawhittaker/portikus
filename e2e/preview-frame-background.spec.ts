import { expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	query,
	startPreviewApp,
	workspacePath,
} from "./helpers";
import { appFrame, appFrameLocator, previewGateway } from "./preview-gateway";

/**
 * The Preview frame's backdrop and what showing a hidden Preview tab does to
 * the page in it (SPEC.md §14.6, §25.8, DESIGN.md theme tokens).
 *
 * While the frame is blank, during a reload or while it repaints after being
 * shown again, its own background shows through. It must be the theme's
 * surface, not white, or a dark workspace flashes white.
 */

/** A project saved with two preview tabs: the first is open, the second is behind it. */
async function openTwoPreviews(
	page: Page,
	workspaceId: string,
	title: string,
): Promise<{ port: number; other: number }> {
	const port = await startPreviewApp(workspaceId, title);
	const other = port === 9999 ? 9998 : 9999;
	const project = await createProject(workspaceId, { name: "flash" });
	await query("update projects set layout = $2 where id = $1", [
		project.id,
		JSON.stringify({
			tabs: [
				{ id: `preview:${port}`, root: { type: "preview", port } },
				{ id: `preview:${other}`, root: { type: "preview", port: other } },
			],
		}),
	]);
	await page.goto(workspacePath(workspaceId, project.id));
	return { port, other };
}

for (const colorScheme of ["light", "dark"] as const) {
	test(`the frame's backdrop is the theme's surface, not white (${colorScheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme });
		const student = await createStudent(context);
		await previewGateway(page);
		const { port } = await openTwoPreviews(page, student.workspaceId, "Backdrop");
		await expect(appFrameLocator(page).locator("h1")).toHaveText("Backdrop", {
			timeout: 20_000,
		});

		const frame = page.getByTestId("preview-frame");
		const pane = page.getByTestId(`preview-pane-${port}`);
		const frameColour = await frame.evaluate(
			(el) => getComputedStyle(el).backgroundColor,
		);
		const paneColour = await pane.evaluate(
			(el) => getComputedStyle(el).backgroundColor,
		);
		// The pane paints var(--surface); the frame matches it in both themes.
		expect(frameColour).toBe(paneColour);
		if (colorScheme === "dark") {
			expect(frameColour).not.toBe("rgb(255, 255, 255)");
		}
	});
}

test("showing a hidden Preview tab repaints the page, it does not reload it", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	await previewGateway(page);
	const { port, other } = await openTwoPreviews(page, student.workspaceId, "Kept");
	await expect(appFrameLocator(page).locator("h1")).toHaveText("Kept", {
		timeout: 20_000,
	});

	// A value only this document holds is gone if the page reloads.
	await appFrame(page).evaluate(() => {
		(window as unknown as { __kept: string }).__kept = "still here";
	});
	const navigations: string[] = [];
	page.on("framenavigated", (frame) => navigations.push(frame.url()));

	await page.getByTestId(`tab-preview:${other}`).click();
	await expect(page.getByTestId(`preview-pane-${port}`)).toBeHidden();
	await page.getByTestId(`tab-preview:${port}`).click();
	await expect(page.getByTestId(`preview-pane-${port}`)).toBeVisible();
	await expect(appFrameLocator(page).locator("h1")).toBeVisible();

	expect(
		await appFrame(page).evaluate(
			() => (window as unknown as { __kept?: string }).__kept,
		),
	).toBe("still here");
	expect(navigations).toEqual([]);
});
