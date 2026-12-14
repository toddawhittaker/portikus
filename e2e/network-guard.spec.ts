import { expect, type Page, test } from "@playwright/test";
import {
	createStudent,
	expectNoViolations,
	expectReflowAt320,
	lockSharedState,
	openAdmin,
	openDetail,
	query,
	SETTINGS_ROW_LOCK,
	studentIn,
	toast,
	workspacePath,
} from "./helpers";

/**
 * The network guard as people see it (SPEC.md sections 19.4, 20.1, 25.8,
 * ADR 0089): the student's notice and Monitor line, the administrator's
 * Throttled (network) row, marker and Lift throttle, and the Network guard
 * section of Settings. The worker does not run here, so a throttle is
 * written to the row as the worker would leave it. Dark mode runs first.
 */

const SCHEMES = ["dark", "light"] as const;

/** One upload throttle, as the worker writes it: 7 Mbit/s average, above 5, held to 2. */
function uploadThrottle(): string {
	return JSON.stringify({
		at: new Date().toISOString(),
		windowMinutes: 15,
		up: { averageMbit: 7.4, thresholdMbit: 5, rateMbit: 2 },
		down: null,
	});
}

async function throttle(workspaceId: string, value: string | null): Promise<void> {
	await query(
		"update workspaces set network_throttle = $2, updated_at = now() where id = $1",
		[workspaceId, value],
	);
}

async function storedThrottle(workspaceId: string): Promise<unknown> {
	const rows = await query<{ network_throttle: unknown }>(
		"select network_throttle from workspaces where id = $1",
		[workspaceId],
	);
	return rows[0]?.network_throttle;
}

/** "since Sep 25, 14:02": a direction's own time, in whatever locale the browser has. */
const SINCE = "since [A-Z][a-z]{2} \\d{1,2}, \\d{2}:\\d{2}( [AP]M)?";

/** Both directions slowed, the upload ten minutes before the download, the download's time left to the throttle's `at`. */
function bothThrottle(): string {
	const now = Date.now();
	return JSON.stringify({
		at: new Date(now - 10 * 60_000).toISOString(),
		windowMinutes: 15,
		up: {
			at: new Date(now - 10 * 60_000).toISOString(),
			averageMbit: 7.4,
			thresholdMbit: 5,
			rateMbit: 2,
		},
		down: {
			at: new Date(now).toISOString(),
			averageMbit: 140,
			thresholdMbit: 100,
			rateMbit: 10,
		},
	});
}

for (const scheme of SCHEMES) {
	test(`a student whose upload was slowed sees why, and Monitor says the same (${scheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await createStudent(context);
		await throttle(student.workspaceId, uploadThrottle());
		await page.goto(workspacePath(student.workspaceId));

		const notice = page.getByTestId("network-throttle-notice");
		await expect(notice).toBeVisible({ timeout: 15_000 });
		await expect(notice).toContainText("Your workspace's network has been slowed down");
		await expect(notice).toContainText(
			new RegExp(
				`Slowed to 2 Mbit/s up ${SINCE} because it uploaded over 5 Mbit/s for 15 minutes\\.`,
			),
		);
		await expect(notice).toContainText("Downloads are not affected.");
		// It is a CPU-free slowdown: the CPU notice does not appear.
		await expect(page.getByTestId("throttle-notice")).toHaveCount(0);
		await page.screenshot({ path: `screenshots/network-notice-${scheme}.png` });
		await expectNoViolations(page);

		// Monitor carries the same sentence beside the caps now in force.
		await notice.getByRole("button", { name: "Open Monitor" }).click();
		const slowed = page.getByTestId("monitor-network-throttle");
		await expect(slowed).toHaveText(
			new RegExp(
				`^Slowed to 2 Mbit/s up ${SINCE} because it uploaded over 5 Mbit/s for 15 minutes$`,
			),
		);
		await expect(page.getByTestId("monitor-network-limit")).toContainText(
			"up to 2 Mbit/s up",
		);
		await page.screenshot({ path: `screenshots/network-monitor-${scheme}.png` });
		await expectNoViolations(page);

		// Dismissing lasts for this slowdown; focus returns to the work area.
		await notice.getByRole("button", { name: /^Dismiss the network/ }).click();
		await expect(notice).toHaveCount(0);
		await expect(page.getByRole("main", { name: "Work area" })).toBeFocused();
	});

	test(`an administrator sees the reason, the marker and Lift throttle, and lifting clears them (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await studentIn(browser, "NetGuard");
		await throttle(student.workspaceId, uploadThrottle());
		await openAdmin(page);

		const panel = await openDetail(page, student.name, {
			readyRegion: "Resource guard",
		});
		const guard = panel.getByRole("region", { name: "Resource guard" });
		await expect(guard.getByTestId("detail-guard-network")).toContainText(
			"Throttled (network) since",
		);
		await expect(guard.getByTestId("detail-guard-network")).toContainText(
			new RegExp(
				`Upload ${SINCE} averaged 7.4 Mbit/s over 15 minutes, above 5 Mbit/s, and is held to 2 Mbit/s\\.`,
			),
		);
		await expect(guard.getByTestId("detail-guard-cpu")).toHaveText("Normal");
		// The shared marker in the Users list, beside the name.
		await expect(
			page
				.getByTestId(`account-row-${student.userId}`)
				.getByText("Throttled (network)", { exact: true }),
		).toBeVisible();
		await page.screenshot({ path: `screenshots/network-admin-${scheme}.png` });
		await expectNoViolations(page);

		await guard
			.getByRole("button", { name: `Lift throttle on ${student.name}'s workspace` })
			.click();
		await expect(toast(page, "Network throttle lifted")).toBeVisible();
		// The button went with the throttle, so focus lands on the heading and shows a ring.
		const heading = guard.getByRole("heading", { name: "Resource guard" });
		await expect(heading).toBeFocused();
		await expect(heading).not.toHaveCSS("outline-style", "none");
		await page.screenshot({ path: `screenshots/network-lifted-focus-${scheme}.png` });
		await expect(guard.getByTestId("detail-guard-network")).toHaveText("Normal");
		await expect(
			page
				.getByTestId(`account-row-${student.userId}`)
				.getByText("Throttled (network)", { exact: true }),
		).toHaveCount(0);
		expect(await storedThrottle(student.workspaceId)).toBeNull();
	});
}

test("each direction reads its own time: the student's notice, Monitor and the administrator's panel", async ({
	page,
	context,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await createStudent(context);
	const name = `NetTimes ${student.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	await throttle(student.workspaceId, bothThrottle());
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("network-throttle-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	const text = (await notice.textContent()) ?? "";
	const times = [
		...text.matchAll(/since ([A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}(?: [AP]M)?)/g),
	].map((match) => match[1]);
	// Two directions, two readings, ten minutes apart.
	expect(times).toHaveLength(2);
	expect(times[0]).not.toBe(times[1]);
	await expect(notice).toContainText("to 2 Mbit/s up");
	await expect(notice).toContainText("to 10 Mbit/s down");
	await expect(notice).not.toContainText("not affected");
	await notice.getByRole("button", { name: "Open Monitor" }).click();
	await expect(page.getByTestId("monitor-network-throttle")).toContainText(
		`${times[0]} because it uploaded`,
	);
	await expect(page.getByTestId("monitor-network-throttle")).toContainText(
		`${times[1]} because it downloaded`,
	);

	const admin = await browser.newContext({ colorScheme: "dark" });
	const adminPage = await admin.newPage();
	await openAdmin(adminPage);
	const panel = await openDetail(adminPage, name, {
		readyRegion: "Resource guard",
	});
	const line = panel.getByTestId("detail-guard-network");
	await expect(line).toContainText(`Upload since ${times[0]} averaged 7.4 Mbit/s`);
	await expect(line).toContainText(`Download since ${times[1]} averaged 140 Mbit/s`);
	// The heading is the earlier of the two.
	await expect(line).toContainText(`Throttled (network) since ${times[0]}`);
	await admin.close();
});

/** Upload judged over 15 minutes, download over 5: each direction keeps its own window. */
function mixedWindows(): string {
	return JSON.stringify({
		at: new Date().toISOString(),
		windowMinutes: 15,
		up: { averageMbit: 7.4, thresholdMbit: 5, rateMbit: 2 },
		down: { windowMinutes: 5, averageMbit: 140, thresholdMbit: 100, rateMbit: 10 },
	});
}

test("each direction quotes its own window: the notice, Monitor and the administrator's panel", async ({
	page,
	context,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await createStudent(context);
	const name = `NetWindow ${student.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		student.userId,
		name,
	]);
	await throttle(student.workspaceId, mixedWindows());
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("network-throttle-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await expect(notice).toContainText(/uploaded over 5 Mbit\/s for 15 minutes/);
	await expect(notice).toContainText(/downloaded over 100 Mbit\/s for 5 minutes/);
	await page.screenshot({ path: "screenshots/network-windows-notice-dark.png" });
	await notice.getByRole("button", { name: "Open Monitor" }).click();
	const slowed = page.getByTestId("monitor-network-throttle");
	await expect(slowed).toContainText(/uploaded over 5 Mbit\/s for 15 minutes/);
	await expect(slowed).toContainText(/downloaded over 100 Mbit\/s for 5 minutes/);

	const admin = await browser.newContext({ colorScheme: "dark" });
	const adminPage = await admin.newPage();
	await openAdmin(adminPage);
	const panel = await openDetail(adminPage, name, { readyRegion: "Resource guard" });
	const line = panel.getByTestId("detail-guard-network");
	await expect(line).toContainText(
		"averaged 7.4 Mbit/s over 15 minutes, above 5 Mbit/s",
	);
	await expect(line).toContainText(
		"averaged 140 Mbit/s over 5 minutes, above 100 Mbit/s",
	);
	await adminPage.screenshot({ path: "screenshots/network-windows-panel-dark.png" });
	await expectNoViolations(adminPage);
	await admin.close();
});

test("a download that trips after the student dismissed the upload notice shows it again; a lift does not", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await createStudent(context);
	const upOnly = {
		at: new Date(Date.now() - 5 * 60_000).toISOString(),
		windowMinutes: 15,
		up: { averageMbit: 7.4, thresholdMbit: 5, rateMbit: 2 },
		down: null,
	};
	await throttle(student.workspaceId, JSON.stringify(upOnly));
	await page.goto(workspacePath(student.workspaceId));
	const notice = page.getByTestId("network-throttle-notice");
	await expect(notice).toBeVisible({ timeout: 15_000 });
	await expect(notice).toContainText("Downloads are not affected.");
	await notice.getByRole("button", { name: /^Dismiss the network/ }).click();
	await expect(notice).toHaveCount(0);

	// The download trips later, with its own time; the upload is still slowed.
	const down = {
		at: new Date().toISOString(),
		averageMbit: 140,
		thresholdMbit: 100,
		rateMbit: 10,
	};
	await throttle(student.workspaceId, JSON.stringify({ ...upOnly, down }));
	await expect(notice).toBeVisible({ timeout: 30_000 });
	await expect(notice).toContainText("to 10 Mbit/s down");
	await page.screenshot({ path: "screenshots/network-notice-added-dark.png" });
	await expectNoViolations(page);
	await notice.getByRole("button", { name: /^Dismiss the network/ }).click();
	await expect(notice).toHaveCount(0);

	// The upload lifts and the download stays: the notice does not come back.
	await throttle(student.workspaceId, JSON.stringify({ ...upOnly, up: null, down }));
	await page.waitForTimeout(8_000);
	await expect(notice).toHaveCount(0);
});

test("a network slowdown is on the Health tab's Needs attention list, with the owner and the figures", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await studentIn(browser, "NetGuard");
	await throttle(student.workspaceId, bothThrottle());
	await openAdmin(page);
	await page.goto("/admin/health");
	const attention = page.getByRole("region", { name: "Needs attention" });
	await expect(attention).toBeVisible({ timeout: 15_000 });
	const row = attention
		.getByTestId("health-guard")
		.getByRole("row")
		.filter({ hasText: student.name });
	await expect(row).toContainText("Slowed (network)");
	await expect(row).toContainText(
		"Network upload 7.4, download 140 Mbit/s over 15 minutes",
	);
	await expect(
		row.getByRole("link", { name: `Inspect ${student.name}'s workspace` }),
	).toBeVisible();
	await page.screenshot({ path: "screenshots/network-health-dark.png" });
	await expectNoViolations(page);
	await page.emulateMedia({ colorScheme: "light" });
	await expectNoViolations(page);
	await page.emulateMedia({ colorScheme: "dark" });
	// Lifted, the row goes.
	await throttle(student.workspaceId, null);
	await page.reload();
	await expect(page.getByTestId("health-verdict").getByText(student.name)).toHaveCount(
		0,
		{ timeout: 15_000 },
	);
});

test("an override the throttle holds lower is not shown as waiting, until the lift leaves it unapplied", async ({
	page,
	browser,
}) => {
	const student = await studentIn(browser, "NetGuard");
	// A 5 Mbit/s upload cap, held to 2 by the throttle: the instance has 2, as the sync leaves it.
	await query(
		`update workspaces
		    set limits_config = '{"networkUpMbit": 5}', limits_applied = '{"networkUpMbit": 2}',
		        network_throttle = $2, updated_at = now()
		  where id = $1`,
		[student.workspaceId, uploadThrottle()],
	);
	await openAdmin(page);
	const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
	await expect(panel.getByTestId("detail-limits")).toContainText("5 Mbit/s upload");
	await expect(panel.getByTestId("detail-guard-network")).toContainText("Throttled");
	await expect(panel.getByTestId("detail-limits-pending")).toHaveCount(0);

	// Lifted, the instance still holds 2 until the next sync restores the 5.
	await panel
		.getByRole("button", { name: `Lift throttle on ${student.name}'s workspace` })
		.click();
	await expect(toast(page, "Network throttle lifted")).toBeVisible();
	await expect(panel.getByTestId("detail-limits-pending")).toBeVisible();
});

test("a lift that finds nothing to lift says so instead of claiming success", async ({
	page,
	browser,
}) => {
	const student = await studentIn(browser, "NetGuard");
	await throttle(student.workspaceId, uploadThrottle());
	await openAdmin(page);
	const panel = await openDetail(page, student.name, { readyRegion: "Resource guard" });
	await expect(panel.getByTestId("detail-guard-network")).toContainText("Throttled");
	// Someone else lifted it first.
	await throttle(student.workspaceId, null);
	await panel
		.getByRole("button", { name: `Lift throttle on ${student.name}'s workspace` })
		.click();
	await expect(toast(page, "Could not lift the throttle")).toBeVisible();
});

test.describe("the Network guard section of Settings", () => {
	test.describe.configure({ mode: "serial" });

	interface Saved {
		network_guard_enabled: boolean;
		network_guard_window_minutes: number;
		network_throttle_up_mbit: number;
		network_throttle_down_mbit: number;
	}
	const COLUMNS =
		"network_guard_enabled, network_guard_window_minutes, network_throttle_up_mbit, network_throttle_down_mbit";

	async function saved(): Promise<Saved> {
		const [row] = await query<Saved>(`select ${COLUMNS} from settings limit 1`);
		if (!row) throw new Error("no settings row");
		return row;
	}

	let before: Saved;
	let release: (() => Promise<void>) | undefined;

	test.beforeAll(async () => {
		// The wait for other workers' repeats counts against this hook.
		test.setTimeout(600_000);
		release = await lockSharedState(SETTINGS_ROW_LOCK);
		before = await saved();
	});

	test.afterAll(async () => {
		await query(
			`update settings set network_guard_enabled = $1, network_guard_window_minutes = $2,
			        network_throttle_up_mbit = $3, network_throttle_down_mbit = $4`,
			[
				before.network_guard_enabled,
				before.network_guard_window_minutes,
				before.network_throttle_up_mbit,
				before.network_throttle_down_mbit,
			],
		);
		await release?.();
	});

	async function openSection(page: Page) {
		await openAdmin(page);
		await page.goto("/admin/settings");
		const section = page.getByRole("region", { name: "Network guard" });
		await expect(section.getByRole("textbox").first()).toBeVisible({ timeout: 15_000 });
		return section;
	}

	for (const scheme of SCHEMES) {
		test(`the section reads the rules in plain words and has no automatic violations (${scheme})`, async ({
			page,
		}) => {
			await page.emulateMedia({ colorScheme: scheme });
			const section = await openSection(page);
			await expect(section.getByTestId("network-preview")).toContainText(
				"uploads more than",
			);
			await section.scrollIntoViewIfNeeded();
			await page.screenshot({ path: `screenshots/network-settings-${scheme}.png` });
			await expectNoViolations(page);
		});
	}

	test("an administrator saves the window, the slowed upload and the tick box, and they show after a reload", async ({
		page,
	}) => {
		const section = await openSection(page);
		const window = section.getByRole("textbox", { name: "Averaging period" });
		const upload = section.getByRole("textbox", { name: "Upload while slowed" });
		const tick = section.getByRole("checkbox", {
			name: "Slow workspaces that use the network heavily",
		});
		await window.fill("20");
		await upload.fill("1");
		await tick.setChecked(!before.network_guard_enabled);
		// Nothing is saved until Save.
		expect(await saved()).toEqual(before);
		await section.getByRole("button", { name: "Save network guard" }).click();
		await expect(page.getByTestId("settings-network-state")).toHaveText("Saved.");
		expect(await saved()).toEqual({
			...before,
			network_guard_enabled: !before.network_guard_enabled,
			network_guard_window_minutes: 20,
			network_throttle_up_mbit: 1,
		});

		await page.reload();
		await expect(window).toHaveValue("20", { timeout: 15_000 });
		await expect(upload).toHaveValue("1");
		await expect(tick).toBeChecked({ checked: !before.network_guard_enabled });
	});

	test("a slowed speed at or above the heavy figure is refused at its field and nothing is sent", async ({
		page,
	}) => {
		const section = await openSection(page);
		const download = section.getByRole("textbox", { name: "Download while slowed" });
		await expect(download).not.toHaveValue("", { timeout: 15_000 });
		const start = await saved();
		// The heavy download figure is 100 Mbit/s unless changed, and 100 is not below it.
		await download.fill("100");
		await section.getByRole("button", { name: "Save network guard" }).click();
		await expect(download).toHaveAttribute("aria-invalid", "true");
		await expect(download).toHaveAccessibleDescription(
			/Enter a speed below the heavy download figure/,
		);
		await expect(download).toBeFocused();
		expect(await saved()).toEqual(start);
		await expectNoViolations(page);
	});

	test("the section reflows at 320 px", async ({ page }) => {
		await openSection(page);
		await expectReflowAt320(page);
	});
});
