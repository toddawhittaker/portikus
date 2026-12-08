import { expect, type Page, test } from "@playwright/test";
import { ADMIN_INDEX } from "../apps/web/src/admin/search/adminIndex";
import { ADMIN_TABS } from "../apps/web/src/admin/tabs";
import {
	BACKUP_CHANNEL_LOCK,
	backupSet,
	hostReport,
	hostStatus,
	resetBackups,
} from "./backup-channel";
import {
	expectNoViolations,
	expectReflowAt320,
	lockSharedState,
	loginAs,
} from "./helpers";

/**
 * The admin search box (SPEC.md sections 20.1 and 25.8): type a
 * setting's name or what it does, jump to its tab, and land with focus on the
 * section. Dark first, then light. The box searches a fixed index of the
 * admin UI's own labels in the browser and sends nothing to a server.
 */

const BOX = { name: "Search settings" };

/** The search's own results; a select's options on the page are not them. */
function results(page: Page) {
	return page.getByRole("listbox", { name: "Search results" }).getByRole("option");
}

function box(page: Page) {
	return page.getByRole("combobox", BOX);
}

async function openAdmin(page: Page, path = "/admin/users") {
	await loginAs(page, "carol");
	await page.goto(path);
	await expect(page.getByRole("heading", { level: 2 }).first()).toBeVisible({
		timeout: 15_000,
	});
}

/** Focus is on the element, and it is in view of the scrolling frame. */
async function expectLanded(page: Page, id: string) {
	const target = page.locator(`[id="${id}"]`);
	await expect(target).toBeFocused({ timeout: 15_000 });
	await expect(target).toBeInViewport();
}

for (const colorScheme of ["dark", "light"] as const) {
	test.describe(`in the ${colorScheme} theme`, () => {
		test.beforeEach(async ({ page }) => {
			await page.emulateMedia({ colorScheme });
		});

		test("typing a synonym and pressing Enter opens the tab and focuses the section", async ({
			page,
		}) => {
			await openAdmin(page);
			await box(page).click();
			await box(page).fill("smtp");

			await expect(box(page)).toHaveAttribute("aria-expanded", "true");
			const first = results(page).first();
			await expect(first).toHaveText(/Email and alerts/);
			await expect(first).toHaveAttribute("aria-selected", "true");
			await expect(box(page)).toHaveAttribute(
				"aria-activedescendant",
				(await first.getAttribute("id")) ?? "",
			);
			await box(page).press("Enter");

			await expect(page).toHaveURL(/\/admin\/settings#settings-mail$/);
			await expectLanded(page, "settings-mail");
			await expect(box(page)).toHaveValue("");
			await expect(page.getByRole("listbox")).toHaveCount(0);
			// The Settings tab is the one open.
			await expect(page.getByTestId("admin-tab-settings")).toHaveAttribute(
				"aria-current",
				"page",
			);
		});

		test("the arrow keys choose among results, and Escape clears the box", async ({
			page,
		}) => {
			await openAdmin(page);
			await box(page).click();
			await box(page).fill("keys");
			const options = results(page);
			await expect(options).toHaveCount(2);
			await expect(options.nth(0)).toHaveText(/API keys/);
			await expect(options.nth(1)).toHaveText(/Coding agent keys/);

			await box(page).press("ArrowDown");
			await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
			await expect(options.nth(0)).toHaveAttribute("aria-selected", "false");
			await box(page).press("ArrowDown");
			await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
			await box(page).press("ArrowUp");
			await box(page).press("Enter");
			await expect(page).toHaveURL(/\/admin\/ai#ai-agent-keys-title$/);
			await expectLanded(page, "ai-agent-keys-title");

			await page.goto("/admin/users");
			await box(page).click();
			await box(page).fill("zz");
			await box(page).press("Escape");
			await expect(box(page)).toHaveValue("");
			await expect(page.getByRole("listbox")).toHaveCount(0);
		});

		test("a click on a result does the same", async ({ page }) => {
			await openAdmin(page);
			await box(page).fill("idle");
			await results(page).filter({ hasText: "When workspaces stop" }).click();

			await expect(page).toHaveURL(/\/admin\/settings#settings-stop$/);
			await expectLanded(page, "settings-stop");
		});

		test("a tab's own result opens the tab and focuses its heading", async ({
			page,
		}) => {
			await openAdmin(page);
			await box(page).fill("certificate");
			await box(page).press("Enter");

			await expect(page).toHaveURL(/\/admin\/certificate$/);
			await expect(page.locator("[data-admin-heading]")).toBeFocused({
				timeout: 15_000,
			});
			await expect(page.locator("[data-admin-heading]")).toHaveText("Certificate");
		});

		test("the new places of this epic are found, and land", async ({ page }) => {
			await openAdmin(page);
			const places: [string, RegExp, string][] = [
				[
					"incident controls",
					/\/admin\/settings#settings-incident$/,
					"settings-incident",
				],
				[
					"coding agent keys",
					/\/admin\/ai#ai-agent-keys-title$/,
					"ai-agent-keys-title",
				],
				["end every session", /\/admin\/users#end-all-sessions$/, "end-all-sessions"],
				["network limit", /\/admin\/users#admin-users-network$/, "admin-users-network"],
				["download audit", /\/admin\/audit#audit-export$/, "audit-export"],
			];
			for (const [query, url, id] of places) {
				await box(page).fill(query);
				await box(page).press("Enter");
				await expect(page).toHaveURL(url);
				await expectLanded(page, id);
			}
		});

		test("a section this site does not draw lands on its tab's heading", async ({
			page,
		}) => {
			// The LDAP carry-over shows only while LDAP is the provider in force.
			await openAdmin(page);
			await box(page).fill("new directory");
			await expect(results(page).first()).toHaveText(/Moving to a new directory/);
			await box(page).press("Enter");
			await expect(page).toHaveURL(/\/admin\/signin#admin-signin-ldap$/);
			await expect(page.locator("[id='admin-signin-ldap']")).toHaveCount(0);
			await expect(page.locator("[data-admin-heading]")).toBeFocused({
				timeout: 15_000,
			});
			await expect(page.locator("[data-admin-heading]")).toHaveText("Sign-in");
		});

		test("`/` opens the box from the page, but not from a text field", async ({
			page,
		}) => {
			await openAdmin(page);
			await page.keyboard.press("/");
			await expect(box(page)).toBeFocused();
			await expect(box(page)).toHaveValue("");

			// In the Users filter, the slash is a character.
			const filter = page.getByTestId("admin-filter-text");
			await filter.click();
			await page.keyboard.type("a/b");
			await expect(filter).toBeFocused();
			await expect(filter).toHaveValue("a/b");
			// On a link, it is the shortcut.
			await page.getByTestId("admin-tab-keys").focus();
			await page.keyboard.press("/");
			await expect(box(page)).toBeFocused();
		});

		test("Escape from a `/` search gives focus back to where it was", async ({
			page,
		}) => {
			await openAdmin(page);
			const link = page.getByTestId("admin-tab-logs");
			await link.focus();
			await page.keyboard.press("/");
			await expect(box(page)).toBeFocused();
			await page.keyboard.press("Escape");
			await expect(link).toBeFocused();
		});

		test("the count is announced politely, and so is no result", async ({ page }) => {
			await openAdmin(page);
			const status = page.getByTestId("admin-search-status");
			await expect(status).toHaveAttribute("aria-live", "polite");
			await expect(status).toHaveText("");

			await box(page).fill("keys");
			await expect(status).toHaveText("2 results");
			await box(page).fill("end every session");
			await expect(status).toHaveText("1 result");

			await box(page).fill("zxqv");
			await expect(status).toHaveText("No results");
			await expect(page.getByRole("listbox")).toHaveCount(0);
			await expect(box(page)).toHaveAttribute("aria-expanded", "false");
			await expect(page.getByTestId("admin-search-none")).toContainText("zxqv");
			// Enter with nothing to choose changes nothing.
			await box(page).press("Enter");
			await expect(page).toHaveURL(/\/admin\/users$/);
		});

		test("accents and capitals do not matter", async ({ page }) => {
			await openAdmin(page);
			await box(page).fill("EMÀIL");
			await expect(results(page).first()).toHaveText(/Email and alerts/);
		});

		test("a link with a section in it lands on the section when the page opens", async ({
			page,
		}) => {
			await openAdmin(page, "/admin/settings#settings-aup");
			await expectLanded(page, "settings-aup");
		});

		test("the results in the header float over the page, above the content", async ({
			page,
		}) => {
			await openAdmin(page);
			await box(page).fill("settings");
			const list = page.getByRole("listbox", { name: "Search results" });
			await expect(list).toBeVisible();
			const area = await list.boundingBox();
			expect(area?.y).toBeGreaterThan(40);
			// The top of the list is what is hit there, not the page under it.
			const hit = await page.evaluate(
				({ x, y }) =>
					document.elementFromPoint(x, y)?.closest("[role=listbox]") !== null,
				{ x: (area?.x ?? 0) + 20, y: (area?.y ?? 0) + 12 },
			);
			expect(hit).toBe(true);
			// Clicking the page closes it.
			await page.getByTestId("admin-content").click({ position: { x: 5, y: 400 } });
			await expect(list).toHaveCount(0);
		});

		test("the page with results open has no violations", async ({ page }) => {
			await openAdmin(page);
			await box(page).fill("settings");
			await expect(results(page).first()).toBeVisible();
			await expectNoViolations(page);
		});

		test("the page with no result has no violations", async ({ page }) => {
			await openAdmin(page);
			await box(page).fill("zxqv");
			await expect(page.getByTestId("admin-search-none")).toBeVisible();
			await expectNoViolations(page);
		});

		test("the empty box, with its shortcut hint, has no violations", async ({
			page,
		}) => {
			await openAdmin(page);
			await expectNoViolations(page);
		});

		test("at 768 px and 1024 px the box sits in the header and its results stay in the window", async ({
			page,
		}) => {
			await openAdmin(page);
			for (const width of [1024, 768, 560]) {
				await page.setViewportSize({ width, height: 800 });
				await box(page).fill("settings");
				const field = await box(page).boundingBox();
				expect(field?.y, `${width}: in the header`).toBeLessThan(48);
				expect((field?.x ?? 0) + (field?.width ?? 0)).toBeLessThanOrEqual(width);
				await expect(results(page).first()).toBeVisible();
				for (const option of await results(page).all()) {
					const area = await option.boundingBox();
					expect(area?.x).toBeGreaterThanOrEqual(0);
					expect((area?.x ?? 0) + (area?.width ?? 0)).toBeLessThanOrEqual(width);
				}
				await box(page).press("Escape");
			}
		});

		test("at 320 px the box moves into the rail, and its results reflow without scrolling sideways", async ({
			page,
		}) => {
			await openAdmin(page);
			await page.setViewportSize({ width: 320, height: 640 });
			const rail = page.getByRole("navigation", { name: "Administration" });
			await expect(rail.getByRole("combobox", BOX)).toBeVisible();
			await expect(page.getByTestId("app-header").getByRole("combobox")).toHaveCount(0);
			await box(page).fill("settings");
			await expect(results(page).first()).toBeVisible();
			await expectReflowAt320(page);
			// Every result sits inside the window's width.
			for (const option of await results(page).all()) {
				const area = await option.boundingBox();
				expect(area?.x).toBeGreaterThanOrEqual(0);
				expect((area?.x ?? 0) + (area?.width ?? 0)).toBeLessThanOrEqual(320);
			}
			await box(page).press("Enter");
			await expect(page).toHaveURL(/\/admin\/settings$/);
			await expect(page.locator("[data-admin-heading]")).toBeFocused({
				timeout: 15_000,
			});
			await expectReflowAt320(page);
		});
	});
}

/** Every id of a tab, once its data has arrived; the ones drawn only in some states of the site are not asked for. */
async function missingOn(page: Page, tab: string): Promise<string[]> {
	await page.goto(`/admin/${tab}`);
	await expect(page.locator("[data-admin-heading]")).toBeVisible({ timeout: 15_000 });
	const missing: string[] = [];
	for (const entry of ADMIN_INDEX.filter((one) => one.tab === tab)) {
		if (entry.id === null || entry.when) continue;
		// A section draws once its tab's data has arrived.
		const there = await page
			.locator(`[id="${entry.id}"]`)
			.waitFor({ state: "attached", timeout: 10_000 })
			.then(
				() => true,
				() => false,
			);
		if (!there) missing.push(`${tab}: ${entry.label} (${entry.id})`);
	}
	return missing;
}

test("every place the index names is on its tab", async ({ page }) => {
	test.setTimeout(180_000);
	// A renamed or removed section would leave a result that goes nowhere.
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	const present = await page
		.getByTestId("admin-frame")
		.getByRole("link")
		.allInnerTexts();
	const missing: string[] = [];
	for (const tab of ADMIN_TABS) {
		// Backups draws its groups once a host has reported; the next test seeds that.
		if (tab === "backups") continue;
		if (tab === "shell" && !present.includes("Root shell")) continue;
		missing.push(...(await missingOn(page, tab)));
	}
	expect(missing).toEqual([]);
});

test.describe("with a backup host reporting", () => {
	test.describe.configure({ mode: "serial" });
	let release: (() => Promise<void>) | undefined;
	test.beforeAll(async () => {
		release = await lockSharedState(BACKUP_CHANNEL_LOCK);
	});
	test.afterAll(async () => {
		await release?.();
	});

	test("every place the index names on the Backups tab is there", async ({ page }) => {
		await resetBackups();
		hostReport(hostStatus({ sets: [backupSet("20260920T023000Z", [])] }));
		await page.emulateMedia({ colorScheme: "dark" });
		await openAdmin(page);
		await expect(await missingOn(page, "backups")).toEqual([]);
		await resetBackups();
	});
});
