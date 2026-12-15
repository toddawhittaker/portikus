/**
 * Voice input fails safe (SPEC.md section 25.10): when the settings
 * request fails, the browser cannot know the administrator's switch, so no
 * microphone shows, whether the switch is off or left on. Dictation under
 * way stops the moment a refetch reports the switch off. It writes the
 * voice switch, so it runs alone under both locks.
 */
import { expect, type Page, test } from "@playwright/test";
import {
	expectConnected,
	expectNoViolations,
	holdSharedState,
	query,
	routeApi,
	SETTINGS_ROW_LOCK,
	VOICE_SWITCH_LOCK,
} from "./helpers";
import { type FakeSpeechWindow, fakeSpeech, openTerminal } from "./voice-helpers";

test.describe.configure({ mode: "serial" });

const releases: (() => Promise<void>)[] = [];

test.beforeAll(async () => {
	releases.push(await holdSharedState(SETTINGS_ROW_LOCK));
	releases.push(await holdSharedState(VOICE_SWITCH_LOCK));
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

test("a failed settings request hides voice even when the administrator left it on, and a good one brings it back", async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await query("update settings set voice_input_enabled = true where id = 1");
	await fakeSpeech(page);
	await failSettings(page);
	const id = await openTerminal(page, context);
	await expect(page.getByTestId(`terminal-actions-${id}`)).toBeVisible();
	await expect(page.getByTestId(`terminal-voice-${id}`)).toHaveCount(0);

	// The same page with the settings readable shows the microphone.
	await page.unrouteAll({ behavior: "ignoreErrors" });
	await page.reload();
	await expect(page.getByTestId(`terminal-voice-${id}`)).toBeVisible({
		timeout: 15_000,
	});
});

test("dictation stops when a refetch reports voice turned off, and a late phrase is not typed", async ({
	page,
	context,
}) => {
	test.setTimeout(120_000);
	await query("update settings set voice_input_enabled = true where id = 1");
	await fakeSpeech(page);
	const sent: string[] = [];
	page.on("websocket", (socket) => {
		if (!/\/terminals\/[^/]+\/ws/.test(socket.url())) return;
		socket.on("framesent", (frame) => {
			if (typeof frame.payload !== "string") return;
			try {
				const message = JSON.parse(frame.payload) as { type?: string; data?: string };
				if (message.type === "input" && typeof message.data === "string") {
					sent.push(message.data);
				}
			} catch {
				// Not a JSON frame.
			}
		});
	});
	const id = await openTerminal(page, context);
	const button = page.getByTestId(`terminal-voice-${id}`);
	await button.hover();
	await page.mouse.down();
	await expect(button).toHaveAttribute("aria-pressed", "true");

	// The administrator turns voice off; the next refetch (a return to the tab) sees it.
	await query("update settings set voice_input_enabled = false where id = 1");
	const refetched = page.waitForResponse(
		(response) => response.url().endsWith("/me/settings") && response.ok(),
	);
	// Settings count as stale after 5 seconds.
	await page.waitForTimeout(5_500);
	await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
	await refetched;
	await expect(button).toHaveCount(0);
	await page.mouse.up();

	// The recognizer was aborted, and a phrase it had already heard goes nowhere.
	await expect
		.poll(() =>
			page.evaluate(() => (window as unknown as FakeSpeechWindow).__speech.aborted),
		)
		.toBe(1);
	await page.evaluate(() =>
		(window as unknown as FakeSpeechWindow).__speech.say("rm -rf nothing", true),
	);
	await page.waitForTimeout(500);
	expect(sent.join("")).not.toContain("rm -rf nothing");
});
