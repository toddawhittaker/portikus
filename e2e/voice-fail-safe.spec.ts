/**
 * Voice input fails safe (SPEC.md section 25.10, #2474): when the
 * administrator turned voice off and the settings request then fails, the
 * browser keeps the last value it read, so no microphone shows. With
 * nothing remembered, a failed request leaves voice on, the decided
 * default. It writes the voice switch, so it runs alone under both locks.
 */
import { expect, type Page, test } from "@playwright/test";
import {
	expectConnected,
	expectNoViolations,
	lockSharedState,
	query,
	routeApi,
	SETTINGS_ROW_LOCK,
	VOICE_SWITCH_LOCK,
} from "./helpers";
import { type FakeSpeechWindow, fakeSpeech, openTerminal } from "./voice-helpers";

test.describe.configure({ mode: "serial" });

const releases: (() => Promise<void>)[] = [];

test.beforeAll(async () => {
	test.setTimeout(600_000);
	releases.push(await lockSharedState(SETTINGS_ROW_LOCK));
	releases.push(await lockSharedState(VOICE_SWITCH_LOCK));
});

test.afterAll(async () => {
	await query("update settings set voice_input_enabled = true where id = 1");
	for (const release of releases.reverse()) await release();
});

/** Every read of the student's settings from now on answers 503. */
async function failSettings(page: Page): Promise<void> {
	await routeApi(page, "**/me/settings", (route, request) =>
		request.method() === "GET"
			? route.fulfill({
					status: 503,
					contentType: "application/json",
					body: JSON.stringify({ code: "UNAVAILABLE", message: "Try again." }),
				})
			: route.fallback(),
	);
}

for (const colorScheme of ["light", "dark"] as const) {
	test(`voice turned off stays hidden when the settings request then fails (${colorScheme})`, async ({
		page,
		context,
	}) => {
		test.setTimeout(120_000);
		await query("update settings set voice_input_enabled = false where id = 1");
		await page.emulateMedia({ colorScheme });
		await fakeSpeech(page);
		const id = await openTerminal(page, context);
		await expect(page.getByTestId(`terminal-actions-${id}`)).toBeVisible();
		await expect(page.getByTestId(`terminal-voice-${id}`)).toHaveCount(0);

		// The next load cannot read the site's switch.
		const failed = page.waitForResponse(
			(response) =>
				response.url().endsWith("/me/settings") && response.status() === 503,
		);
		await failSettings(page);
		await page.reload();
		await failed;
		// The app does not retry, so the request has failed for good; once the
		// terminal is back, the page has drawn with the failure.
		await expectConnected(page, id);
		await expect(page.getByTestId(`terminal-actions-${id}`)).toBeVisible();
		await expect(page.getByTestId(`terminal-voice-${id}`)).toHaveCount(0);
		// The hold-to-talk key does not start it either.
		await page.locator(`[data-testid=terminal-pane-${id}] .xterm-screen`).click();
		await page.keyboard.press("Alt+Shift+KeyM");
		expect(
			await page.evaluate(
				() => (window as unknown as FakeSpeechWindow).__speech.started,
			),
		).toBe(0);
		await expectNoViolations(page, `[data-testid=terminal-actions-${id}]`);
	});
}

test("with nothing remembered, a failed settings request leaves voice on, the default", async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await query("update settings set voice_input_enabled = false where id = 1");
	await fakeSpeech(page);
	// A browser that never read the site's switch.
	await failSettings(page);
	const id = await openTerminal(page, context);
	await expect(page.getByTestId(`terminal-voice-${id}`)).toBeVisible({
		timeout: 15_000,
	});
});
