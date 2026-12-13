import { expect, type Page, test } from "@playwright/test";

/**
 * The signed-out pages' one call to action is found by role and name, reached
 * by keyboard, and goes to the institution sign-in (SPEC.md sections 5.3,
 * 25.8). It is drawn with the shared primary Button class.
 */
const SCREENS = [
	{ path: "/", testId: "page-signin", name: "Continue to institution sign-in" },
	{ path: "/session-ended", testId: "page-session-ended", name: "Sign in again" },
];

async function expectPrimaryButton(page: Page, name: string): Promise<void> {
	const link = page.getByRole("link", { name });
	await expect(link).toBeVisible({ timeout: 15_000 });
	await expect(link).toHaveAttribute("href", "/auth/login");
	// The shared primary Button draws a transparent 1px border, the old copy had none.
	await expect(link).toHaveCSS("border-top-width", "1px");
	await expect(link).toHaveCSS("text-decoration-line", "none");
	// Tab reaches it, with a focus ring.
	await link.focus();
	await expect(link).toBeFocused();
	await expect(link).not.toHaveCSS("outline-style", "none");
}

for (const { path, testId, name } of SCREENS) {
	test(`${path}: the primary button is a named link and signs in`, async ({ page }) => {
		await page.goto(path);
		await expect(page.getByTestId(testId)).toBeVisible({ timeout: 15_000 });
		await expectPrimaryButton(page, name);
		const request = page.waitForRequest(/\/auth\/login/);
		await page.keyboard.press("Enter");
		await request;
	});
}
