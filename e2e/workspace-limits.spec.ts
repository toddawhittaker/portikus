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
		if (report.host) {
			report.host.profileLimits = {
				cpu: "1",
				memory: "1GiB",
				processes: "999",
				networkUp: "3Mbit",
				networkDown: "4Mbit",
			};
		}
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
