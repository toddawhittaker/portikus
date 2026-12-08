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

/** The red, green and blue of an `rgb(...)` or `rgba(...)` string. */
function channels(colour: string): [number, number, number] {
	const [r = 0, g = 0, b = 0] = (colour.match(/[\d.]+/g) ?? []).map(Number);
	return [r, g, b];
}

/** WCAG relative luminance. */
function luminance(colour: [number, number, number]): number {
	const [r = 0, g = 0, b = 0] = colour.map((value) => {
		const unit = value / 255;
		return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

// A student's page that sets no background of its own is drawn with black
// text. Whatever the browser paints behind it in a dark workspace has to be
// readable, so the test reads the rendered pixel and not the CSS.
for (const colorScheme of ["light", "dark"] as const) {
	test(`a page with no background of its own is readable in the frame (${colorScheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme });
		const student = await createStudent(context);
		await previewGateway(page);
		await openTwoPreviews(page, student.workspaceId, "Plain");
		const heading = appFrameLocator(page).locator("h1");
		await expect(heading).toHaveText("Plain", { timeout: 20_000 });

		const text = await heading.evaluate((el) => {
			const own = getComputedStyle(el);
			return {
				colour: own.color,
				background: getComputedStyle(document.body).backgroundColor,
				root: getComputedStyle(document.documentElement).backgroundColor,
			};
		});
		// The page really has nothing of its own behind the text.
		expect(text.background).toBe("rgba(0, 0, 0, 0)");
		expect(text.root).toBe("rgba(0, 0, 0, 0)");

		const box = await heading.boundingBox();
		if (!box) throw new Error("the heading has no box");
		// A point on the heading's row, past the end of its text.
		const shot = await page.screenshot({
			clip: {
				x: box.x + box.width - 24,
				y: box.y + box.height / 2,
				width: 1,
				height: 1,
			},
		});
		const behind = await page.evaluate(async (base64) => {
			const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
			const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
			const canvas = new OffscreenCanvas(1, 1);
			const context2d = canvas.getContext("2d");
			if (!context2d) throw new Error("no canvas");
			context2d.drawImage(bitmap, 0, 0);
			return Array.from(context2d.getImageData(0, 0, 1, 1).data.slice(0, 3));
		}, shot.toString("base64"));
		const ratio = contrast(channels(text.colour), behind as [number, number, number]);
		expect(
			ratio,
			`text ${text.colour} on rendered ${behind.join(",")}`,
		).toBeGreaterThanOrEqual(4.5);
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
