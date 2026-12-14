import { expect, test } from "@playwright/test";
import {
	expectNoViolations,
	expectReflowAt320,
	lockSharedState,
	openAdmin,
	openDetail,
	query,
	routeApi,
	SETTINGS_ROW_LOCK,
	studentIn,
} from "./helpers";

/**
 * The site's workspace limits on the Settings tab and where they show
 * (SPEC.md sections 19.4, 20.1, 25.8): the seven values, what the home and
 * Docker sizes apply to, and the Limits dialog reading its "site value" hint
 * from these settings rather than the workspace profile. Dark mode runs
 * first. Only the home and Docker sizes are changed here, and they are put
 * back, so no other spec's site values move.
 */

const SCHEMES = ["dark", "light"] as const;

interface Saved {
	workspace_home_gib: number;
	workspace_docker_gib: number;
}

test.describe.configure({ mode: "serial" });

async function saved(): Promise<Saved> {
	const [row] = await query<Saved>(
		"select workspace_home_gib, workspace_docker_gib from settings limit 1",
	);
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
		"update settings set workspace_home_gib = $1, workspace_docker_gib = $2",
		[before.workspace_home_gib, before.workspace_docker_gib],
	);
	await release?.();
});

/**
 * Gives a Health report a host whose profile says `profileLimits`. No worker
 * runs in e2e, so the report has no host unless a spec seeded a
 * `health_samples` row, and the Platform card's Workspace limits line only
 * shows with a host. A stand-in host keeps these tests off that shared table,
 * which admin-health.spec.ts empties while it runs.
 */
function withHost(
	report: { host: Record<string, unknown> | null },
	profileLimits: Record<string, string>,
): void {
	report.host = {
		loadAverage: [0.5, 0.4, 0.3],
		cpuCount: 4,
		memory: { usedBytes: 4 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
		pool: {
			usedBytes: 40 * 1024 ** 3,
			totalBytes: 100 * 1024 ** 3,
			metadataPercent: 12,
		},
		image: { fingerprint: "abcdef0123456789abcdef", serial: "2026.09.9" },
		...report.host,
		profileLimits,
	};
}

async function openSection(page: import("@playwright/test").Page) {
	await openAdmin(page);
	await page.goto("/admin/settings");
	const section = page.getByRole("region", { name: "Workspace limits" });
	await expect(section.getByRole("textbox").first()).toBeVisible({ timeout: 15_000 });
	return section;
}

for (const scheme of SCHEMES) {
	test(`the section lists the seven limits, says the sizes are for new workspaces, and has no automatic violations (${scheme})`, async ({
		page,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		const section = await openSection(page);
		await expect(
			section.getByRole("heading", { level: 4 }).allTextContents(),
		).resolves.toEqual(["While a workspace runs", "When a workspace is created"]);
		for (const name of [
			"CPUs",
			"Memory",
			"Processes",
			"Upload",
			"Download",
			"Home size",
			"Docker size",
		]) {
			await expect(section.getByRole("textbox", { name, exact: true })).toBeVisible();
		}
		for (const name of ["Home size", "Docker size"]) {
			const box = section.getByRole("textbox", { name, exact: true });
			await expect(box).toHaveAccessibleDescription(
				/Existing workspaces keep theirs\./,
			);
			await expect(box).toHaveAccessibleDescription(/New workspaces only\./);
		}
		await section.scrollIntoViewIfNeeded();
		await page.screenshot({ path: `screenshots/workspace-limits-${scheme}.png` });
		// Scanning while the section is scrolled into view can leave a "More about"
		// toggle half under the sticky section index, which axe reads as an
		// obscured target; scan the layout, not where the scroll stopped.
		await page.getByTestId("page-admin").evaluate((main) => {
			main.scrollTop = 0;
		});
		await expectNoViolations(page);
	});
}

test("an administrator saves the home and Docker sizes, and they show after a reload", async ({
	page,
}) => {
	const section = await openSection(page);
	const home = section.getByRole("textbox", { name: "Home size", exact: true });
	const docker = section.getByRole("textbox", { name: "Docker size", exact: true });
	await expect(home).toHaveValue(String(before.workspace_home_gib));
	await home.fill("30");
	await docker.fill("22");
	// Nothing is saved until Save.
	expect(await saved()).toEqual(before);
	await section.getByRole("button", { name: "Save workspace limits" }).click();
	await expect(page.getByTestId("settings-limits-state")).toHaveText("Saved.");
	expect(await saved()).toEqual({ workspace_home_gib: 30, workspace_docker_gib: 22 });

	await page.reload();
	await expect(home).toHaveValue("30", { timeout: 15_000 });
	await expect(docker).toHaveValue("22");
});

test("out-of-range values are refused with an error at each field, and nothing is sent", async ({
	page,
}) => {
	const section = await openSection(page);
	const processes = section.getByRole("textbox", { name: "Processes", exact: true });
	const home = section.getByRole("textbox", { name: "Home size", exact: true });
	await expect(home).not.toHaveValue("");
	const start = await saved();
	await processes.fill("100");
	await home.fill("5000");
	await section.getByRole("button", { name: "Save workspace limits" }).click();
	await expect(processes).toHaveAttribute("aria-invalid", "true");
	await expect(home).toHaveAttribute("aria-invalid", "true");
	await expect(processes).toHaveAccessibleDescription(
		/Enter a whole number from 500 to 32,768\./,
	);
	await expect(home).toHaveAccessibleDescription(
		/Enter a whole number of GiB from 1 to 1,024\./,
	);
	await expect(page.getByTestId("settings-limits-state")).toContainText(
		"fix Processes and save again",
	);
	expect(await saved()).toEqual(start);
	await expectNoViolations(page);
});

test("the section reflows at 320 px", async ({ page }) => {
	await openSection(page);
	await expectReflowAt320(page);
});

test("the Limits dialog's site value comes from these settings, not the workspace profile", async ({
	page,
	browser,
}) => {
	const student = await studentIn(browser, "SiteLimit");
	// A Health report whose profile says other numbers than the settings do.
	await routeApi(page, "**/admin/health", async (route) => {
		const response = await route.fetch();
		const report = await response.json();
		withHost(report, {
			cpu: "1",
			memory: "1GiB",
			processes: "999",
			networkUp: "3Mbit",
			networkDown: "4Mbit",
		});
		await route.fulfill({ response, json: report });
	});
	await openAdmin(page);
	const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
	await expect(panel.getByTestId("detail-limits")).toContainText("(site value)");
	await expect(panel.getByTestId("detail-limits")).not.toContainText("999");
	await panel
		.getByRole("button", { name: `Edit limits for ${student.name}'s workspace` })
		.click();
	const dialog = page.getByRole("dialog", {
		name: `Limits for ${student.name}'s workspace`,
	});
	const upload = dialog.getByRole("textbox", { name: "Upload", exact: true });
	const [settings] = await query<{ workspace_network_up_mbit: number }>(
		"select workspace_network_up_mbit from settings limit 1",
	);
	await expect(upload).toHaveAccessibleDescription(
		new RegExp(`Site value: ${settings?.workspace_network_up_mbit} Mbit/s\\.`),
	);
	await expect(upload).not.toHaveAccessibleDescription(/Site value: 3 Mbit\/s/);
});

test("the Health tab's Workspace limits line shows these settings, not the profile's starting values", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	// A Health report whose profile says other numbers than the settings do.
	await routeApi(page, "**/admin/health", async (route) => {
		const response = await route.fetch();
		const report = await response.json();
		withHost(report, { cpu: "1", memory: "1GiB", processes: "999" });
		await route.fulfill({ response, json: report });
	});
	const [row] = await query<{
		workspace_cpu: number;
		workspace_memory_mib: number;
		workspace_processes: number;
	}>(
		"select workspace_cpu, workspace_memory_mib, workspace_processes from settings limit 1",
	);
	if (!row) throw new Error("no settings row");
	await page.goto("/admin/health");
	const line = page.getByTestId("health-workspace-limits");
	await expect(line).toBeVisible({ timeout: 15_000 });
	const cpus = `${row.workspace_cpu} ${row.workspace_cpu === 1 ? "CPU" : "CPUs"}`;
	await expect(line).toContainText(cpus);
	await expect(line).toContainText(
		`${row.workspace_processes.toLocaleString("en-US")} processes`,
	);
	await expect(line).not.toContainText("999");
	await expect(line).not.toContainText("1GiB");
	await line.scrollIntoViewIfNeeded();
	await page.screenshot({ path: "screenshots/health-site-limits-dark.png" });
	for (const colorScheme of ["dark", "light"] as const) {
		await page.emulateMedia({ colorScheme });
		await expectNoViolations(page);
	}
});

const OVER_MEMORY = "This host has only 8192 MiB of memory.";
const UNKNOWN_HOST =
	"The host has not reported its CPUs and memory yet, so this limit cannot be checked. Try again in a minute.";

test("a memory above the host's is refused at the Memory box on the Settings tab, and the edit stays", async ({
	page,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	// The host's size is not what the test machine reports, so the API's answer is served.
	await routeApi(page, "**/admin/settings", async (route, request) => {
		if (request.method() !== "PUT") return route.fallback();
		return route.fulfill({
			status: 400,
			json: { code: "VALIDATION_FAILED", message: OVER_MEMORY },
		});
	});
	const section = await openSection(page);
	const memory = section.getByRole("textbox", { name: "Memory", exact: true });
	const start = await saved();
	await memory.fill("16384");
	await section.getByRole("button", { name: "Save workspace limits" }).click();
	await expect(memory).toHaveAttribute("aria-invalid", "true");
	await expect(memory).toHaveAccessibleDescription(new RegExp(OVER_MEMORY));
	await expect(memory).toBeFocused();
	await expect(memory).toHaveValue("16384");
	await expect(
		section.getByRole("textbox", { name: "CPUs", exact: true }),
	).not.toHaveAttribute("aria-invalid", "true");
	await section.scrollIntoViewIfNeeded();
	await page.screenshot({ path: "screenshots/limits-memory-refused-dark.png" });
	// The refusal scrolls the pane to the Memory box, at times leaving a section's
	// "More about" toggle half under the sticky section index, which axe reads as
	// an obscured target; scan the layout, not where the scroll stopped.
	await page.getByTestId("page-admin").evaluate((main) => {
		main.scrollTop = 0;
	});
	await expectNoViolations(page);
	expect(await saved()).toEqual(start);
});

test("a refusal while the host's size is unknown is marked at the box the save changed", async ({
	page,
}) => {
	await routeApi(page, "**/admin/settings", async (route, request) => {
		if (request.method() !== "PUT") return route.fallback();
		return route.fulfill({
			status: 409,
			json: { code: "HOST_CAPACITY_UNKNOWN", message: UNKNOWN_HOST },
		});
	});
	const section = await openSection(page);
	const cpus = section.getByRole("textbox", { name: "CPUs", exact: true });
	await expect(cpus).not.toHaveValue("");
	await cpus.fill("3");
	await section.getByRole("button", { name: "Save workspace limits" }).click();
	await expect(cpus).toHaveAttribute("aria-invalid", "true");
	await expect(cpus).toHaveAccessibleDescription(
		/has not reported its CPUs and memory/,
	);
	await expect(cpus).toBeFocused();
});

test("the Limits dialog shows the memory refusal at the Memory box and clears it on edit", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await studentIn(browser, "MemRefused");
	await routeApi(page, "**/admin/workspaces/*/limits", async (route, request) => {
		if (request.method() !== "PUT") return route.fallback();
		return route.fulfill({
			status: 400,
			json: { code: "VALIDATION_FAILED", message: OVER_MEMORY },
		});
	});
	await openAdmin(page);
	const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
	await panel
		.getByRole("button", { name: `Edit limits for ${student.name}'s workspace` })
		.click();
	const dialog = page.getByRole("dialog", {
		name: `Limits for ${student.name}'s workspace`,
	});
	const memory = dialog.getByRole("textbox", { name: "Memory", exact: true });
	await memory.fill("16384");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(memory).toHaveAttribute("aria-invalid", "true");
	await expect(memory).toHaveAccessibleDescription(new RegExp(OVER_MEMORY));
	await page.screenshot({ path: "screenshots/limits-dialog-memory-refused-dark.png" });
	await expectNoViolations(page);
	// A corrected box stops showing the refusal.
	await memory.fill("4096");
	await expect(memory).not.toHaveAttribute("aria-invalid", "true");
	await expect(dialog.getByRole("alert")).toHaveCount(0);
	// Saved again, the server refuses with the same message: it shows at the box again.
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(memory).toHaveAttribute("aria-invalid", "true");
	await expect(memory).toHaveAccessibleDescription(new RegExp(OVER_MEMORY));
	await expect(dialog.getByRole("alert")).toHaveCount(1);
});

test("the Limits dialog keeps an unknown-host refusal at the CPUs box until that box is edited", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	const student = await studentIn(browser, "HostUnknown");
	await routeApi(page, "**/admin/workspaces/*/limits", async (route, request) => {
		if (request.method() !== "PUT") return route.fallback();
		return route.fulfill({
			status: 409,
			json: { code: "HOST_CAPACITY_UNKNOWN", message: UNKNOWN_HOST },
		});
	});
	await openAdmin(page);
	const panel = await openDetail(page, student.name, { readyRegion: "Resources" });
	await panel
		.getByRole("button", { name: `Edit limits for ${student.name}'s workspace` })
		.click();
	const dialog = page.getByRole("dialog", {
		name: `Limits for ${student.name}'s workspace`,
	});
	const cpus = dialog.getByRole("textbox", { name: "CPUs", exact: true });
	await cpus.fill("3");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(cpus).toHaveAttribute("aria-invalid", "true");
	await expect(cpus).toHaveAccessibleDescription(
		/has not reported its CPUs and memory/,
	);
	await page.screenshot({ path: "screenshots/limits-dialog-host-unknown-dark.png" });
	await expectNoViolations(page);
	// An edit to another box leaves the refusal on CPUs.
	await dialog.getByRole("textbox", { name: "Processes", exact: true }).fill("800");
	await expect(cpus).toHaveAttribute("aria-invalid", "true");
	// Putting CPUs back to where the dialog opened answers it, and it does not
	// reappear as a second message under the form.
	await cpus.fill("");
	await expect(cpus).not.toHaveAttribute("aria-invalid", "true");
	await expect(dialog.getByRole("alert")).toHaveCount(0);
});
