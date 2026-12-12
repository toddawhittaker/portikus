import { expect, type Page, test } from "@playwright/test";
import { ADMIN_INDEX, whereOf } from "../apps/web/src/admin/search/adminIndex";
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

/** The site's sign-in provider is LDAP as far as the page can tell; no file or setting of the site is touched. */
async function withLdap(page: Page) {
	await page.route("**/admin/signin", async (route) => {
		const request = route.request();
		if (request.method() !== "GET" || request.resourceType() === "document") {
			return route.continue();
		}
		const response = await route.fetch();
		const body = await response.json();
		return route.fulfill({
			response,
			json: {
				...body,
				job: null,
				current: {
					provider: "ldap",
					entraTenantId: null,
					googleDomains: [],
					oidcIssuer: null,
					clientId: null,
					clientSecretSet: false,
					groupsClaim: null,
					groups: {
						student: "portikus-students",
						instructor: "portikus-instructors",
						admin: "portikus-administrators",
					},
					ldapHost: "ad.example.edu",
				},
			},
		});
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
				["download audit", /\/admin\/audit#audit-export$/, "audit-export"],
			];
			for (const [query, url, id] of places) {
				await box(page).fill(query);
				await box(page).press("Enter");
				await expect(page).toHaveURL(url);
				await expectLanded(page, id);
			}
		});

		test("the LDAP carry-over is not offered where LDAP is not the provider", async ({
			page,
		}) => {
			await openAdmin(page);
			await box(page).fill("new directory");
			await expect(page.getByTestId("admin-search-none")).toContainText(
				"new directory",
			);
			await expect(results(page)).toHaveCount(0);
			await expect(page.getByTestId("admin-search-status")).toHaveText("No results");
			// It is not on the Sign-in tab either, so no result could have landed on it.
			await page.goto("/admin/signin");
			await expect(page.locator("[data-admin-heading]")).toBeVisible();
			await expect(page.locator("[id='admin-signin-ldap']")).toHaveCount(0);
		});

		test("where LDAP is the provider the carry-over is found, and takes focus", async ({
			page,
		}) => {
			await withLdap(page);
			await openAdmin(page);
			await box(page).fill("new directory");
			await expect(results(page).first()).toHaveText(/Moving to a new directory/);
			await box(page).press("Enter");
			await expect(page).toHaveURL(/\/admin\/signin#admin-signin-ldap$/);
			const group = page.locator("[id='admin-signin-ldap']");
			await expect(group).toBeVisible({ timeout: 15_000 });
			await expectLanded(page, "admin-signin-ldap");
		});

		for (const width of [1500, 1000, 700]) {
			test(`the network limit is found at the Users tab at ${width} px, with the Network column drawn or not`, async ({
				page,
			}) => {
				await page.setViewportSize({ width, height: 800 });
				await openAdmin(page);
				// The column steps aside in a table narrower than 50rem.
				const column = page.getByTestId("admin-network-heading");
				if (width >= 1500) await expect(column).toBeVisible();
				else await expect(column).toBeHidden();

				await box(page).fill("bandwidth");
				await expect(results(page)).toHaveCount(1);
				await expect(results(page).first()).toHaveText(/Users/);
				await box(page).press("Enter");
				await expect(page).toHaveURL(/\/admin\/users$/);
				const heading = page.locator("[data-admin-heading]");
				await expect(heading).toBeFocused({ timeout: 15_000 });
				await expect(heading).toBeVisible();
				await expect(heading).toHaveText("Users");
			});
		}

		test("`/` opens the box from the page, but not from a text field", async ({
			page,
		}) => {
			await openAdmin(page);
			// With focus on a link in the rail.
			await page.getByTestId("admin-tab-logs").focus();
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

		test("`/` does nothing with focus on the page body (WCAG 2.1.4)", async ({
			page,
		}) => {
			await openAdmin(page);
			await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
			await page.keyboard.press("/");
			await expect(box(page)).not.toBeFocused();
			// With focus in the content, it is the shortcut.
			await page.getByTestId("admin-tab-keys").focus();
			await page.keyboard.press("/");
			await expect(box(page)).toBeFocused();
		});

		test("`/` is left alone while a confirm dialog is open", async ({ page }) => {
			await openAdmin(page);
			await page.getByTestId("end-all-sessions").click();
			const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
			await expect(dialog).toBeVisible();
			await page.keyboard.press("/");
			// The page behind a modal is hidden from the accessibility tree, so the box is found by its test id.
			await expect(page.getByTestId("admin-search")).not.toBeFocused();
			await expect(dialog).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(dialog).toHaveCount(0);
		});

		test("Escape on an empty box that a click reached keeps focus in the box", async ({
			page,
		}) => {
			await openAdmin(page);
			await box(page).click();
			await page.keyboard.press("Escape");
			await expect(box(page)).toBeFocused();
			await box(page).fill("keys");
			await page.keyboard.press("Escape");
			await expect(box(page)).toHaveValue("");
			await page.keyboard.press("Escape");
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

		test("Back to an address with a section jumps to it again", async ({ page }) => {
			await openAdmin(page, "/admin/settings#settings-aup");
			await expectLanded(page, "settings-aup");

			await box(page).fill("smtp");
			await box(page).press("Enter");
			await expect(page).toHaveURL(/#settings-mail$/);
			await expectLanded(page, "settings-mail");

			await page.goBack();
			await expect(page).toHaveURL(/#settings-aup$/);
			await expectLanded(page, "settings-aup");
			await page.goForward();
			await expectLanded(page, "settings-mail");
		});

		test("an address that cannot be decoded still opens the page", async ({ page }) => {
			await openAdmin(page, "/admin/settings#100%");
			await expect(page.locator("[data-admin-heading]")).toHaveText("Settings", {
				timeout: 15_000,
			});
			await expect(box(page)).toBeVisible();
		});

		test("an address naming something that is not a section of the index takes no focus", async ({
			page,
		}) => {
			await openAdmin(page, "/admin/settings#admin-title");
			await expect(page.locator("[data-admin-heading]")).toHaveText("Settings");
			// Real time on purpose: nothing should happen, so there is no event to
			// wait for. Long enough for a jump to have landed, had there been one.
			await page.waitForTimeout(1500);
			await expect(page.locator("[id='admin-title']")).not.toBeFocused();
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

/** The entries on `tab` the search offers on a site with no LDAP, or the ones that need it. */
function entriesOn(tab: string, ldap: boolean) {
	return ADMIN_INDEX.filter(
		(entry) =>
			entry.tab === tab && entry.id !== null && (entry.when === "ldap") === ldap,
	);
}

/**
 * What is wrong with the places the index names on one tab, once its data has
 * arrived: each must be on the page, and a search for it must offer it once,
 * land with focus on it, and leave it drawn.
 */
async function problemsOn(page: Page, tab: string, ldap = false): Promise<string[]> {
	await page.goto(`/admin/${tab}`);
	await expect(page.locator("[data-admin-heading]")).toBeVisible({ timeout: 15_000 });
	const problems: string[] = [];
	for (const entry of entriesOn(tab, ldap)) {
		const name = `${tab}: ${entry.label} (${entry.id})`;
		const target = page.locator(`[id="${entry.id}"]`);
		const there = await target.waitFor({ state: "attached", timeout: 10_000 }).then(
			() => true,
			() => false,
		);
		if (!there) {
			problems.push(`${name} is not on the tab`);
			continue;
		}
		await box(page).fill(entry.label);
		const offered = results(page)
			.filter({ has: page.locator(".pk-adminsearch-label", { hasText: entry.label }) })
			.filter({ has: page.getByText(whereOf(entry), { exact: true }) });
		// A label may be inside another ("Test" in "Test a host"): the one named exactly.
		const exact = offered.filter({
			has: page.getByText(entry.label, { exact: true }),
		});
		if ((await exact.count()) !== 1) {
			problems.push(`${name} is not offered once`);
			await box(page).fill("");
			continue;
		}
		await exact.click();
		const focused = await expect(target)
			.toBeFocused({ timeout: 10_000 })
			.then(
				() => true,
				() => false,
			);
		if (!focused) problems.push(`${name} did not take focus`);
		else if (!(await target.isVisible())) problems.push(`${name} is not visible`);
		else if (!(await target.isEnabled())) problems.push(`${name} is disabled`);
	}
	return problems;
}

test("every place the index names is on its tab, offered, drawn and takes focus", async ({
	page,
}) => {
	test.setTimeout(300_000);
	// A renamed or removed section would leave a result that goes nowhere.
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	const present = await page
		.getByTestId("admin-frame")
		.getByRole("link")
		.allInnerTexts();
	const problems: string[] = [];
	for (const tab of ADMIN_TABS) {
		// Backups draws its groups once a host has reported; the next test seeds that.
		if (tab === "backups") continue;
		if (tab === "shell" && !present.includes("Root shell")) continue;
		problems.push(...(await problemsOn(page, tab)));
	}
	expect(problems).toEqual([]);
});

test("the places that need LDAP are offered, drawn and take focus where LDAP is the provider", async ({
	page,
}) => {
	await withLdap(page);
	await page.emulateMedia({ colorScheme: "dark" });
	await openAdmin(page);
	// Every state-dependent entry is for LDAP; a new state needs its own case here.
	expect(ADMIN_INDEX.filter((entry) => entry.when).map((entry) => entry.when)).toEqual([
		"ldap",
	]);
	expect(await problemsOn(page, "signin", true)).toEqual([]);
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
		test.setTimeout(180_000);
		await resetBackups();
		hostReport(hostStatus({ sets: [backupSet("20260920T023000Z", [])] }));
		await page.emulateMedia({ colorScheme: "dark" });
		await openAdmin(page);
		expect(await problemsOn(page, "backups")).toEqual([]);
		await resetBackups();
	});
});
