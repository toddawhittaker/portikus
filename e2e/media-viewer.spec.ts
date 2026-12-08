import { expect, type Locator, type Page, test } from "@playwright/test";
import { createStudent, expectNoViolations, openFileTab } from "./helpers";
import { ico, mp3, mp4 } from "./media-fixtures";

/**
 * The file tab shows icons as pictures and plays audio and video in the
 * browser's own players, each named by its file (SPEC.md §13.2, §25.8).
 * The file is served with its type pinned from the name, `nosniff` and the
 * sandbox policy, so a renamed page can never run (SPEC.md §24.3).
 */

/** The inline response behind a viewer element, checked for its pinned headers. */
async function expectPinned(page: Page, element: Locator, type: string) {
	const src = await element.getAttribute("src");
	expect(src).toContain("inline=1");
	const response = await page.request.get(src ?? "");
	expect(response.headers()["content-type"]).toBe(type);
	expect(response.headers()["x-content-type-options"]).toBe("nosniff");
	expect(response.headers()["content-security-policy"]).toMatch(
		/^sandbox; default-src 'none'/,
	);
}

/** Waits until the player has read the file's metadata, so it really plays. */
async function expectPlayable(player: Locator) {
	await expect
		.poll(() => player.evaluate((node) => (node as HTMLMediaElement).readyState), {
			timeout: 15_000,
		})
		.toBeGreaterThanOrEqual(1);
}

test.describe("media in the file tab", () => {
	test.describe.configure({ timeout: 90_000 });

	for (const scheme of ["light", "dark"] as const) {
		test(`an icon opens as a picture (${scheme})`, async ({ page, context }) => {
			await page.emulateMedia({ colorScheme: scheme });
			const student = await createStudent(context);
			await openFileTab(page, student, "Icon", "public/favicon.ico", ico());

			const image = page.getByRole("img", { name: "favicon.ico" });
			await expect(image).toBeVisible({ timeout: 15_000 });
			await expect
				.poll(() => image.evaluate((node) => (node as HTMLImageElement).naturalWidth))
				.toBe(16);
			await expect(page.getByText("Not a text file")).toHaveCount(0);
			await expectPinned(page, image, "image/x-icon");
			await expectNoViolations(page);
		});

		test(`an MP3 plays in an audio player named by the file (${scheme})`, async ({
			page,
			context,
		}) => {
			await page.emulateMedia({ colorScheme: scheme });
			const student = await createStudent(context);
			await openFileTab(page, student, "Audio", "sounds/beep.mp3", mp3());

			const player = page.getByTestId("file-audio-sounds/beep.mp3").locator("audio");
			await expect(player).toBeVisible({ timeout: 15_000 });
			await expect(player).toHaveAccessibleName("beep.mp3");
			await expect(player).toHaveAttribute("controls", "");
			await expectPlayable(player);
			await expect(page.getByText("Not a text file")).toHaveCount(0);
			await expect(
				page.getByRole("button", { name: "Download beep.mp3" }),
			).toBeVisible();
			await expectPinned(page, player, "audio/mpeg");
			await expectNoViolations(page);
		});

		test(`an MP4 plays in a video player named by the file (${scheme})`, async ({
			page,
			context,
		}) => {
			await page.emulateMedia({ colorScheme: scheme });
			const student = await createStudent(context);
			const clip = await mp4(context);
			await openFileTab(page, student, "Video", "clips/demo.mp4", clip);

			const player = page.getByTestId("file-video-clips/demo.mp4").locator("video");
			await expect(player).toBeVisible({ timeout: 15_000 });
			await expect(player).toHaveAccessibleName("demo.mp4");
			await expect(player).toHaveAttribute("controls", "");
			await expectPlayable(player);
			await expect(
				page.getByRole("button", { name: "Download demo.mp4" }),
			).toBeVisible();
			await expectPinned(page, player, "video/mp4");
			await expectNoViolations(page);
		});
	}

	test("a page renamed to .mp3 is never run: the player gives up and offers Download", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		const trap = "<html><body><script>top.mediaRan = true;</script></body></html>";
		await openFileTab(page, student, "Trap", "trap.mp3", trap);

		await expect(
			page.getByRole("heading", { name: "This audio file could not be played" }),
		).toBeVisible({ timeout: 15_000 });
		await expect(page.getByRole("button", { name: "Download trap.mp3" })).toBeVisible();
		expect(
			await page.evaluate(() => (window as { mediaRan?: boolean }).mediaRan),
		).toBeUndefined();
	});

	test("a player that fails while it has focus hands focus to the fallback heading", async ({
		page,
		context,
	}) => {
		const student = await createStudent(context);
		// Hold the file back so the player can take focus before it fails.
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(/[?&]inline=1/, async (route) => {
			await gate;
			await route.continue();
		});
		await openFileTab(page, student, "Broken", "broken.mp3", "this is not audio");

		const player = page.getByTestId("file-audio-broken.mp3").locator("audio");
		await expect(player).toBeVisible({ timeout: 15_000 });
		await player.focus();
		await expect(player).toBeFocused();
		release();

		const heading = page.getByRole("heading", {
			name: "This audio file could not be played",
		});
		await expect(heading).toBeFocused({ timeout: 15_000 });
		await expect(
			page.getByRole("status").filter({ hasText: "could not be played" }),
		).toHaveCount(1);
	});
});
