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
 * The per-workspace bandwidth cap as people see it (SPEC.md sections 19.4,
 * 20.1, 25.8): the Network field in the Limits dialog, the Network column of
 * the Users table, and the student's Monitor line. Dark mode runs first.
 * The worker does not run here, so the cap is checked as stored and shown,
 * not as Incus applies it (infra/tests/bandwidth.sh does that).
 */

const SCHEMES = ["dark", "light"] as const;
const GIB = 1024 ** 3;

/** A fixed Health report, so the site values do not depend on other specs' samples. */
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
		profileLimits: { cpu: "2", memory: "4GiB", processes: "2000", network: "200Mbit" },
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

const SITE_NETWORK = "200 Mbit/s network (site value)";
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
	test(`an administrator sets, changes and clears a cap in the Limits dialog (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await studentIn(browser, "Bandwidth");
		await openLimitsAdmin(page);
		const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
		const line = panel.getByTestId("detail-limits");
		await expect(line).toContainText(SITE_NETWORK);
		const column = page.getByTestId(`account-network-${student.userId}`);

		const dialog = await openLimitsDialog(panel, page, student.name);
		const network = dialog.getByRole("textbox", { name: "Network", exact: true });
		// The unit is read first, then the site value, then what the number covers.
		await expect(network).toHaveAccessibleDescription(
			"Mbit/s Site value: 200 Mbit/s. Up to this much each way. Cached Docker pulls count too.",
		);
		await expect(network).toHaveValue("");
		// Whether a change waits for the next start is decided by one constant; off here.
		await expect(dialog).not.toContainText("Applies at the next start");
		await page.screenshot({ path: `screenshots/bandwidth-dialog-${scheme}.png` });

		// Out of range, not a whole number, or not a number: refused in the form, nothing sent.
		for (const bad of ["0", "10001", "1.5", "fast", "-5"]) {
			await network.fill(bad);
			await dialog.getByTestId("limits-save").click();
			await expect(dialog.getByRole("alert")).toHaveText(NETWORK_RANGE);
			expect(await storedLimits(student.workspaceId)).toBeNull();
		}
		if (scheme === "dark") {
			await page.screenshot({ path: "screenshots/bandwidth-dialog-error-dark.png" });
		}

		// Set a cap.
		await network.fill("20");
		await dialog.getByTestId("limits-save").click();
		await expect(toast(page, "Limits saved")).toBeVisible();
		await expect(dialog).toBeHidden();
		await expect(line).toContainText("20 Mbit/s network");
		await expect(line).not.toContainText("200 Mbit/s");
		await expect(column).toHaveText("20 Mbit/s");
		expect(await storedLimits(student.workspaceId)).toEqual({ networkMbit: 20 });
		const audits = await query<{ metadata: unknown }>(
			"select metadata from audit_events where target = $1 and action = 'workspace.limits_updated' order by id",
			[student.workspaceId],
		);
		expect(audits.map((row) => row.metadata)).toEqual([
			{ from: {}, to: { networkMbit: 20 } },
		]);
		// Until the worker applies it, the panel says the change is on its way.
		await expect(panel.getByTestId("detail-limits-pending")).toBeVisible();

		// Change it: the field opens with the stored number, at both ends of the range.
		const again = await openLimitsDialog(panel, page, student.name);
		await expect(again.getByLabel("Network", { exact: true })).toHaveValue("20");
		await again.getByLabel("Network", { exact: true }).fill("10000");
		await again.getByTestId("limits-save").click();
		await expect(toast(page, "Limits saved")).toBeVisible();
		await expect(column).toHaveText("10,000 Mbit/s");
		expect(await storedLimits(student.workspaceId)).toEqual({ networkMbit: 10000 });
		const lowest = await openLimitsDialog(panel, page, student.name);
		await lowest.getByLabel("Network", { exact: true }).fill("1");
		await lowest.getByTestId("limits-save").click();
		await expect(column).toHaveText("1 Mbit/s");
		expect(await storedLimits(student.workspaceId)).toEqual({ networkMbit: 1 });

		// Clear it: blank returns the workspace to the site value, and the other limits are untouched.
		const clearing = await openLimitsDialog(panel, page, student.name);
		await clearing.getByLabel("CPUs").fill("3");
		await clearing.getByLabel("Network", { exact: true }).fill("");
		await clearing.getByTestId("limits-save").click();
		await expect(toast(page, "Limits saved")).toBeVisible();
		await expect(line).toContainText(SITE_NETWORK);
		await expect(line).toContainText("3 CPUs");
		expect(await storedLimits(student.workspaceId)).toEqual({ cpu: 3 });
		await expect(column).not.toHaveText("1 Mbit/s");
	});
}

test("the Limits dialog's Network field is reached, filled and saved by keyboard", async ({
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

	// CPUs, Memory, Processes, then Network, in reading order.
	const network = dialog.getByLabel("Network", { exact: true });
	await dialog.getByLabel("CPUs").focus();
	for (const label of ["Memory", "Processes", "Network"]) {
		await page.keyboard.press("Tab");
		await expect(
			dialog.getByRole("textbox", { name: label, exact: true }),
		).toBeFocused();
	}
	await page.keyboard.type("45");
	await expect(network).toHaveValue("45");
	// A bad value is announced where the keyboard is, and fixing it saves.
	await page.keyboard.press("Tab");
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(dialog.getByTestId("limits-save")).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(toast(page, "Limits saved")).toBeVisible();
	await expect(dialog).toBeHidden();
	await expect(edit).toBeFocused();
	expect(await storedLimits(student.workspaceId)).toEqual({ networkMbit: 45 });
});

for (const scheme of SCHEMES) {
	test(`the Limits dialog with a Network cap has no automatic violations (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await studentIn(browser, "Bandwidth axe");
		await query("update workspaces set limits_config = $2 where id = $1", [
			student.workspaceId,
			JSON.stringify({ networkMbit: 20 }),
		]);
		await openLimitsAdmin(page);
		const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
		await expect(panel.getByTestId("detail-limits")).toContainText("20 Mbit/s network");
		await expectNoViolations(page);

		const dialog = await openLimitsDialog(panel, page, student.name);
		await expect(dialog.getByLabel("Network", { exact: true })).toHaveValue("20");
		await expectNoViolations(page);
		await dialog.getByLabel("Network", { exact: true }).fill("99999");
		await dialog.getByTestId("limits-save").click();
		await expect(dialog.getByRole("alert")).toHaveText(NETWORK_RANGE);
		await expect(dialog.getByLabel("Network", { exact: true })).toHaveAttribute(
			"aria-invalid",
			"true",
		);
		await expectNoViolations(page);
	});
}

/** Answers the Users list with the given workspaces' caps replaced, as the API would compute them. */
async function withCaps(
	page: Page,
	caps: Record<string, number | null>,
): Promise<void> {
	await routeApi(page, "**/admin/users?*", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as {
			users: { workspace: { id: string; networkMbit: number | null } | null }[];
		};
		for (const user of body.users) {
			if (user.workspace && user.workspace.id in caps) {
				user.workspace.networkMbit = caps[user.workspace.id] ?? null;
			}
		}
		await route.fulfill({ response, json: body });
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
		JSON.stringify({ networkMbit: 20 }),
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

for (const scheme of SCHEMES) {
	test(`the Users table's Network column shows the override and the site value (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const rows = await networkRows(browser);
		// The site value comes from the host's newest sample, which other specs rewrite.
		await withCaps(page, { [rows.onSite.workspaceId]: 200 });
		await openLimitsAdmin(page);
		await page.getByTestId("admin-filter-text").fill(rows.word);
		const table = page.getByTestId("admin-accounts");
		await expect(page.getByTestId("admin-account-count")).toHaveText("3 accounts");

		await expect(
			table
				.getByRole("columnheader")
				.filter({ hasText: /^(Workspace|Network|Activity)/ }),
		).toHaveText(["Workspace", "Network", "Activity"]);
		await expect(
			page.getByTestId(`account-network-${rows.overridden.userId}`),
		).toHaveText("20 Mbit/s");
		await expect(page.getByTestId(`account-network-${rows.onSite.userId}`)).toHaveText(
			"200 Mbit/s",
		);
		await expect(page.getByTestId(`account-network-${rows.bare.userId}`)).toHaveText(
			"—",
		);
		// The figure is visible on a wide table, and the table does not scroll sideways.
		await expect(
			page.getByTestId(`account-network-${rows.overridden.userId}`),
		).toBeVisible();
		const wrap = page.locator(".pk-users-wrap");
		expect(
			await wrap.evaluate((element) => element.scrollWidth - element.clientWidth),
		).toBeLessThanOrEqual(0);
		await page.screenshot({ path: `screenshots/bandwidth-column-${scheme}.png` });
		await expectNoViolations(page);
	});
}

test("the Network column steps aside where the table is narrow, and nothing scrolls sideways at 320 px", async ({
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

	// Between a phone and a wide window, the six columns do not fit whole: Network goes first, Activity stays.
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
	test(`a student's Monitor says how fast the network may go, each way (${scheme})`, async ({
		page,
		context,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const student = await createStudent(context);
		await query("update workspaces set limits_config = $2 where id = $1", [
			student.workspaceId,
			JSON.stringify({ networkMbit: 20 }),
		]);
		await openMonitor(page, student.workspaceId);

		const line = page.getByTestId("monitor-network-limit");
		await expect(line).toHaveText("up to 20 Mbit/s each way");
		// A definition list pairs it with its name, so a reader hears "Network, up to 20 Mbit/s each way".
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
	// A stored cap would show; the socket's workspace message is rewritten to say the cap is unknown,
	// as it is for a site with no health sample yet.
	await query("update workspaces set limits_config = $2 where id = $1", [
		student.workspaceId,
		JSON.stringify({ networkMbit: 20 }),
	]);
	await page.routeWebSocket(/\/workspaces\/[^/]+\/ws$/, (socket) => {
		const server = socket.connectToServer();
		server.onMessage((message) => {
			if (typeof message !== "string") return socket.send(message);
			const parsed = JSON.parse(message) as {
				type: string;
				workspace?: { networkMbit: number | null };
			};
			if (parsed.type === "workspace" && parsed.workspace) {
				parsed.workspace.networkMbit = null;
			}
			socket.send(JSON.stringify(parsed));
		});
	});
	await openMonitor(page, student.workspaceId);
	await expect(page.getByTestId("monitor-network-limit")).toHaveCount(0);
	await expect(page.getByTestId("monitor-receive")).toBeVisible();
	await expectNoViolations(page);
});
