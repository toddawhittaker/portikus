import { randomUUID } from "node:crypto";
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import {
	createSignedInUser,
	createStudent,
	expectNoViolations,
	expectReflowAt320,
	openAdmin,
	openDetail,
	query,
	routeApi,
	studentIn,
	toast,
	workspacePath,
} from "./helpers";

/**
 * The per-workspace upload and download caps as people see them (SPEC.md
 * sections 19.4, 20.1, 25.8): the Upload and Download fields in the Limits
 * dialog, the Network hover of the Users table, and the student's Monitor
 * line. A blank field uses the site's value from Settings (10 Mbit/s up and
 * 200 Mbit/s down unless changed). Dark mode runs first. The worker does not
 * run here, so the caps are checked as stored and shown, not as Incus
 * applies them (infra/tests/bandwidth.sh does that).
 */

const SCHEMES = ["dark", "light"] as const;
const GIB = 1024 ** 3;

/**
 * A fixed Health report, so the host's figures do not depend on other specs' samples.
 * The site values a blank field falls back to come from the Workspace limits settings.
 */
const HEALTH = {
	sampledAt: new Date().toISOString(),
	workerStale: false,
	packageUpdate: null,
	controller: { reachable: true, errorCode: null },
	host: {
		loadAverage: [0.5, 0.4, 0.3],
		cpuCount: 4,
		memory: { usedBytes: 4 * GIB, totalBytes: 16 * GIB },
		pool: { usedBytes: 40 * GIB, totalBytes: 100 * GIB, metadataPercent: 10 },
		profileLimits: {
			cpu: "2",
			memory: "4GiB",
			processes: "2000",
			networkUp: "10Mbit",
			networkDown: "200Mbit",
		},
		image: { fingerprint: null, serial: null },
	},
	workspacesByState: {},
	agents: { answering: 0, running: 0 },
	last24h: {
		startFailures: 0,
		stopFailures: 0,
		forcedStops: 0,
		provisionFailures: 0,
		controllerOutages: 0,
		signInFailures: 0,
		previewRefusals: 0,
	},
	guard: [],
};

const SITE_NETWORK = "10 Mbit/s upload (site value) · 200 Mbit/s download (site value)";
const NETWORK_RANGE = "Enter a whole number from 1 to 10000, or leave it blank.";

async function openLimitsAdmin(page: Page): Promise<void> {
	await routeApi(page, "**/admin/health", (route) => route.fulfill({ json: HEALTH }));
	await openAdmin(page);
}

async function openLimitsDialog(panel: Locator, page: Page, name: string) {
	await panel
		.getByRole("button", { name: `Edit limits for ${name}'s workspace` })
		.click();
	const dialog = page.getByRole("dialog", { name: `Limits for ${name}'s workspace` });
	await expect(dialog).toBeVisible();
	return dialog;
}

async function storedLimits(workspaceId: string): Promise<unknown> {
	const rows = await query<{ limits_config: unknown }>(
		"select limits_config from workspaces where id = $1",
		[workspaceId],
	);
	return rows[0]?.limits_config;
}

for (const scheme of SCHEMES) {
	test(`an administrator sets, changes and clears upload and download caps in the Limits dialog (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await studentIn(browser, "Bandwidth");
		await openLimitsAdmin(page);
		const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
		const line = panel.getByTestId("detail-limits");
		await expect(line).toContainText(SITE_NETWORK);

		const dialog = await openLimitsDialog(panel, page, student.name);
		const upload = dialog.getByRole("textbox", { name: "Upload", exact: true });
		const download = dialog.getByRole("textbox", { name: "Download", exact: true });
		// The unit is read first, then the site value, then what the number covers.
		await expect(upload).toHaveAccessibleDescription(
			"Mbit/s Site value: 10 Mbit/s. Previews the student shares count too.",
		);
		await expect(download).toHaveAccessibleDescription(
			"Mbit/s Site value: 200 Mbit/s. Cached Docker pulls count too.",
		);
		await expect(upload).toHaveValue("");
		await expect(download).toHaveValue("");
		await expect(
			dialog.getByRole("textbox", { name: "Network", exact: true }),
		).toHaveCount(0);
		await page.screenshot({ path: `screenshots/bandwidth-dialog-${scheme}.png` });

		// Out of range, not a whole number, or not a number: refused in the form, nothing sent.
		for (const bad of ["0", "10001", "1.5", "fast", "-5"]) {
			await download.fill(bad);
			await dialog.getByTestId("limits-save").click();
			await expect(dialog.getByRole("alert")).toHaveText(NETWORK_RANGE);
			expect(await storedLimits(student.workspaceId)).toBeNull();
		}
		if (scheme === "dark") {
			await page.screenshot({ path: "screenshots/bandwidth-dialog-error-dark.png" });
		}

		// Set both caps.
		await upload.fill("5");
		await download.fill("20");
		await dialog.getByTestId("limits-save").click();
		await expect(toast(page, "Limits saved")).toBeVisible();
		await expect(dialog).toBeHidden();
		await expect(line).toContainText("5 Mbit/s upload · 20 Mbit/s download");
		await expect(line).not.toContainText("site value) · 200");
		expect(await storedLimits(student.workspaceId)).toEqual({
			networkUpMbit: 5,
			networkDownMbit: 20,
		});
		const audits = await query<{ metadata: unknown }>(
			"select metadata from audit_events where target = $1 and action = 'workspace.limits_updated' order by id",
			[student.workspaceId],
		);
		expect(audits.map((row) => row.metadata)).toEqual([
			{ from: {}, to: { networkUpMbit: 5, networkDownMbit: 20 } },
		]);
		// Until the worker applies it, the panel says the change is on its way.
		await expect(panel.getByTestId("detail-limits-pending")).toBeVisible();

		// Change them: the fields open with the stored numbers, at both ends of the range.
		const again = await openLimitsDialog(panel, page, student.name);
		await expect(again.getByLabel("Upload", { exact: true })).toHaveValue("5");
		await expect(again.getByLabel("Download", { exact: true })).toHaveValue("20");
		await again.getByLabel("Upload", { exact: true }).fill("1");
		await again.getByLabel("Download", { exact: true }).fill("10000");
		await again.getByTestId("limits-save").click();
		await expect(toast(page, "Limits saved")).toBeVisible();
		await expect(line).toContainText("1 Mbit/s upload · 10,000 Mbit/s download");
		expect(await storedLimits(student.workspaceId)).toEqual({
			networkUpMbit: 1,
			networkDownMbit: 10000,
		});

		// Clear upload only: it returns to the site value, download keeps its cap.
		const one = await openLimitsDialog(panel, page, student.name);
		await one.getByLabel("Upload", { exact: true }).fill("");
		await one.getByTestId("limits-save").click();
		await expect(line).toContainText(
			"10 Mbit/s upload (site value) · 10,000 Mbit/s download",
		);
		expect(await storedLimits(student.workspaceId)).toEqual({ networkDownMbit: 10000 });

		// Clear the other: blank returns the workspace to the site values, and the other limits are untouched.
		const clearing = await openLimitsDialog(panel, page, student.name);
		await clearing.getByLabel("CPUs").fill("3");
		await clearing.getByLabel("Download", { exact: true }).fill("");
		await clearing.getByTestId("limits-save").click();
		await expect(toast(page, "Limits saved")).toBeVisible();
		await expect(line).toContainText(SITE_NETWORK);
		await expect(line).toContainText("3 CPUs");
		expect(await storedLimits(student.workspaceId)).toEqual({ cpu: 3 });
	});
}

test("the Limits dialog's Upload and Download fields are reached, filled and saved by keyboard", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await studentIn(browser, "Bandwidth keys");
	await openLimitsAdmin(page);
	const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
	const edit = panel.getByRole("button", {
		name: `Edit limits for ${student.name}'s workspace`,
	});
	await edit.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog", {
		name: `Limits for ${student.name}'s workspace`,
	});
	await expect(dialog).toBeVisible();

	// Escape closes it and gives the keyboard back to the button that opened it.
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(edit).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(dialog).toBeVisible();

	// CPUs, Memory, Processes, then Upload and Download, in reading order.
	await dialog.getByLabel("CPUs").focus();
	for (const label of ["Memory", "Processes", "Upload"]) {
		await page.keyboard.press("Tab");
		await expect(
			dialog.getByRole("textbox", { name: label, exact: true }),
		).toBeFocused();
	}
	await page.keyboard.type("4");
	await page.keyboard.press("Tab");
	await expect(
		dialog.getByRole("textbox", { name: "Download", exact: true }),
	).toBeFocused();
	await page.keyboard.type("45");
	await expect(dialog.getByLabel("Upload", { exact: true })).toHaveValue("4");
	await expect(dialog.getByLabel("Download", { exact: true })).toHaveValue("45");
	// A bad value is announced where the keyboard is, and fixing it saves.
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(dialog.getByTestId("limits-save")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(toast(page, "Limits saved")).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(edit).toBeFocused();
	expect(await storedLimits(student.workspaceId)).toEqual({
		networkUpMbit: 4,
		networkDownMbit: 45,
	});
});

for (const scheme of SCHEMES) {
	test(`the Limits dialog with network caps has no automatic violations (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await studentIn(browser, "Bandwidth axe");
		await query("update workspaces set limits_config = $2 where id = $1", [
			student.workspaceId,
			JSON.stringify({ networkUpMbit: 5, networkDownMbit: 20 }),
		]);
		await openLimitsAdmin(page);
		const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
		await expect(panel.getByTestId("detail-limits")).toContainText(
			"5 Mbit/s upload · 20 Mbit/s download",
		);
		await expectNoViolations(page);

		const dialog = await openLimitsDialog(panel, page, student.name);
		await expect(dialog.getByLabel("Download", { exact: true })).toHaveValue("20");
		await expectNoViolations(page);
		await dialog.getByLabel("Upload", { exact: true }).fill("99999");
		await dialog.getByTestId("limits-save").click();
		await expect(dialog.getByRole("alert")).toHaveText(NETWORK_RANGE);
		await expect(dialog.getByLabel("Upload", { exact: true })).toHaveAttribute(
			"aria-invalid",
			"true",
		);
		await expectNoViolations(page);
	});
}

/** Three people: an override, a workspace on the site value, and an account with no workspace. */
async function networkRows(browser: Browser) {
	// One word no other test's names share, so the filter finds these three alone.
	const word = `Netcol${randomUUID().slice(0, 8)}`;
	const overridden = await studentIn(browser, word);
	const onSite = await studentIn(browser, word);
	await query("update workspaces set limits_config = $2 where id = $1", [
		overridden.workspaceId,
		JSON.stringify({ networkDownMbit: 20 }),
	]);
	const context = await browser.newContext();
	const bare = await createSignedInUser(context, "student");
	await context.close();
	const bareName = `${word} ${bare.userId.slice(0, 8)}`;
	await query("update users set display_name = $2 where id = $1", [
		bare.userId,
		bareName,
	]);
	return { word, overridden, onSite, bare: { ...bare, name: bareName } };
}

/** Gives every listed workspace a Network figure, so its hover (and the caps in it) can be read. */
async function withUsage(page: Page): Promise<void> {
	await routeApi(page, "**/admin/users?*", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as {
			users: { workspace: Record<string, unknown> | null }[];
		};
		for (const user of body.users) {
			if (!user.workspace) continue;
			const window = {
				seconds: 300,
				short: false,
				cpuPercent: 1,
				downMbit: 1,
				upMbit: 1,
			};
			user.workspace.usage = {
				windows: { "1": window, "5": window, "15": window },
				storage: null,
			};
		}
		await route.fulfill({ response, json: body });
	});
}

for (const scheme of SCHEMES) {
	test(`the Users table's Network hover shows the override and the site values (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const rows = await networkRows(browser);
		await withUsage(page);
		await openLimitsAdmin(page);
		await page.getByTestId("admin-filter-text").fill(rows.word);
		const table = page.getByTestId("admin-accounts");
		await expect(page.getByTestId("admin-account-count")).toHaveText("3 accounts");

		await expect(
			table
				.getByRole("columnheader")
				.filter({ hasText: /^(Workspace|CPU|Network|Storage|Activity)/ }),
		).toHaveText(["Workspace", "CPU, 5 min", "Network, 5 min", "Storage", "Activity"]);
		const tip = page.locator(".pk-tooltip");
		const figure = (userId: string) =>
			page.getByTestId(`account-network-${userId}`).locator(":scope > span").first();
		await figure(rows.overridden.userId).hover();
		await expect(tip).toContainText("Caps in force: 20 down, 10 up");
		await page.mouse.move(700, 20, { steps: 8 });
		await figure(rows.onSite.userId).hover();
		await expect(tip).toContainText("Caps in force: 200 down, 10 up");
		await page.keyboard.press("Escape");
		await expect(
			page.getByTestId(`account-network-${rows.bare.userId}`).getByRole("img", {
				name: "No workspace",
			}),
		).toBeVisible();
		await page.screenshot({ path: `screenshots/bandwidth-column-${scheme}.png` });
		await expectNoViolations(page);
	});
}

test("the usage columns step aside where the table is narrow, and nothing scrolls sideways at 320 px", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const rows = await networkRows(browser);
	await openLimitsAdmin(page);
	await page.getByTestId("admin-filter-text").fill(rows.word);
	await expect(page.getByTestId("admin-account-count")).toHaveText("3 accounts");
	const cell = page.getByTestId(`account-network-${rows.overridden.userId}`);
	await expect(cell).toBeVisible();

	// With a detail panel open the table's own box is narrow: the stacked rows drop Network (it is in the panel).
	await openDetail(page, rows.overridden.name, { readyRegion: "Resources" });
	await expect(cell).toBeHidden();
	await expect(
		page.getByRole("button", { name: `Show details for ${rows.overridden.name}` }),
	).toBeVisible();
	await page
		.getByRole("button", { name: `Close details for ${rows.overridden.name}` })
		.click();
	await expect(cell).toBeVisible();

	// Between a phone and a wide window, the nine columns do not fit whole: the usage columns go first, Activity stays.
	const activity = page.getByTestId(`account-activity-${rows.overridden.userId}`);
	await page.setViewportSize({ width: 1024, height: 768 });
	await expect(cell).toBeHidden();
	await expect(activity).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 720 });
	await expect(cell).toBeVisible();

	// Opening the panel narrowed the filter to that one name; widen it to the three again, as a phone shows them.
	await page.getByTestId("admin-filter-text").fill(rows.word);
	await expect(page.locator("[data-testid^=account-row-]")).toHaveCount(3);
	await expectReflowAt320(page);
	await expect(page.locator("[data-testid^=account-row-]")).toHaveCount(3);
	await expect(cell).toBeHidden();
	await expect(
		page.getByRole("button", { name: `Show details for ${rows.onSite.name}` }),
	).toBeVisible();
	await expect(page.getByTestId(`account-activity-${rows.onSite.userId}`)).toBeHidden();
	await page.screenshot({ path: "screenshots/bandwidth-column-320-dark.png" });
});

/** The student's workspace on its Monitor tab, with the usage sample in. */
async function openMonitor(page: Page, workspaceId: string): Promise<void> {
	await page.goto(workspacePath(workspaceId));
	await page.getByRole("tab", { name: "Monitor" }).click();
	await expect(page.getByTestId("monitor-cpu")).toBeVisible({ timeout: 15_000 });
}

for (const scheme of SCHEMES) {
	test(`a student's Monitor says how fast the network may go, up and down (${scheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await createStudent(context);
		await query("update workspaces set limits_config = $2 where id = $1", [
			student.workspaceId,
			JSON.stringify({ networkDownMbit: 20 }),
		]);
		await openMonitor(page, student.workspaceId);

		const line = page.getByTestId("monitor-network-limit");
		// Upload is the site's value, download the override.
		await expect(line).toHaveText("up to 10 Mbit/s up, 20 Mbit/s down");
		// A definition list pairs it with its name, so a reader hears "Network, up to ...".
		await expect(line.locator("xpath=preceding-sibling::dt[1]")).toHaveText("Network");
		// A fixed limit, not a penalty: no notice, no alert, no warning words.
		const monitor = page.getByTestId("monitor");
		await expect(monitor).not.toContainText(/limit reached|at its limit|slow/i);
		await expect(monitor.getByRole("alert")).toHaveCount(0);
		// It sits with the network rates, after Disk.
		const labels = await monitor.locator(".pk-monitor-stats dt").allTextContents();
		expect(labels).toEqual(["CPU", "Memory", "Disk", "Network", "Receive", "Transmit"]);
		// The narrow pane holds it whole.
		expect(
			await line.evaluate((element) => element.scrollWidth - element.clientWidth),
		).toBeLessThanOrEqual(0);
		await page.screenshot({ path: `screenshots/bandwidth-monitor-${scheme}.png` });
		await expectNoViolations(page);
	});
}

test("a workspace with no known cap has no Network line in Monitor", async ({
	page,
	context,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await createStudent(context);
	// The socket's workspace message is rewritten to say the caps are unknown,
	// as it is for a site with no settings row yet.
	await page.routeWebSocket(/\/workspaces\/[^/]+\/ws$/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => {
			if (typeof message !== "string") return socket.send(message);
			const parsed = JSON.parse(message) as {
				type: string;
				workspace?: { networkUpMbit: number | null; networkDownMbit: number | null };
			};
			if (parsed.type === "workspace" && parsed.workspace) {
				parsed.workspace.networkUpMbit = null;
				parsed.workspace.networkDownMbit = null;
			}
			socket.send(JSON.stringify(parsed));
		});
	});
	await openMonitor(page, student.workspaceId);
	await expect(page.getByTestId("monitor-network-limit")).toHaveCount(0);
	await expect(page.getByTestId("monitor-receive")).toBeVisible();
	await expectNoViolations(page);
});
