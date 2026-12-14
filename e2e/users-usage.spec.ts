import { randomUUID } from "node:crypto";
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import {
	expectNoViolations,
	expectReflowAt320,
	openAdmin,
	openDetail,
	query,
	routeApi,
	studentIn,
} from "./helpers";

/**
 * The Users table's CPU, Network and Storage columns (SPEC.md sections
 * 20.1 and 25.8): the figures, the 1, 5 and 15 minute window switch, sorting
 * done by the server, and a stopped workspace. The worker samples nothing in
 * this run, so the usage the API will attach is stood in for at the network:
 * the real list is fetched and each account gets the figures below, ordered
 * the way the server will order them. Dark mode runs first.
 */

const SCHEMES = ["dark", "light"] as const;
const GIB = 1024 ** 3;
const WINDOWS = ["1", "5", "15"] as const;
type Minutes = (typeof WINDOWS)[number];

interface Figures {
	cpu: Record<Minutes, number | null>;
	/** Down and up Mbit/s per window; null where a direction has no counters. */
	net: Record<Minutes, [number | null, number | null] | null>;
	/** Windows that a restart cut short. */
	short?: Minutes[];
	/** Total and Docker GiB, with the other volumes; null when the host reports none. */
	storage: { total: number; docker: number } | null;
}

/** Three students whose order differs by column and by window. */
const FIGURES = {
	busy: {
		cpu: { "1": 95, "5": 80, "15": 20 },
		net: { "1": [5, 1], "5": [4, 1], "15": [1, 0.5] },
		storage: { total: 2.4, docker: 1.1 },
	},
	steady: {
		cpu: { "1": 10, "5": 30, "15": 60 },
		net: { "1": [40, 2], "5": [60.4, 3.2], "15": [90, 5] },
		storage: { total: 9.8, docker: 7.5 },
	},
	stopped: {
		cpu: { "1": null, "5": null, "15": null },
		net: { "1": null, "5": null, "15": null },
		storage: { total: 6.5, docker: 3.1 },
	},
} satisfies Record<string, Figures>;
type Who = keyof typeof FIGURES;

interface Row {
	who: Who;
	id: string;
	workspaceId: string;
	name: string;
}

/** Three students sharing one search word, plus the figures for each. */
async function seedStudents(browser: Browser): Promise<{ word: string; rows: Row[] }> {
	const word = `Usage${randomUUID().slice(0, 8)}`;
	const rows: Row[] = [];
	for (const who of Object.keys(FIGURES) as Who[]) {
		const student = await studentIn(browser, word);
		rows.push({
			who,
			id: student.userId,
			workspaceId: student.workspaceId,
			name: student.name,
		});
	}
	const stopped = rows.find((row) => row.who === "stopped");
	if (stopped) {
		await query(
			"update workspaces set state = 'stopped', desired_state = 'stopped' where id = $1",
			[stopped.workspaceId],
		);
	}
	return { word, rows };
}

interface ListedUser {
	id: string;
	workspace: Record<string, unknown> | null;
}

/**
 * Stand in for the API's usage figures: fetch the real list (without the usage
 * sort, which this build's server does not know yet), attach figures to the
 * seeded accounts, and order by the requested column and window.
 */
async function serveUsage(
	page: Page,
	rows: Row[],
	requests: string[],
	figures: Record<Who, Figures> = FIGURES,
): Promise<void> {
	const byUser = new Map(rows.map((row) => [row.id, figures[row.who]]));
	await routeApi(page, "**/admin/users?*", async (route, request) => {
		const url = new URL(request.url());
		requests.push(url.search);
		const sort = url.searchParams.get("sort") ?? "account";
		const minutes = (url.searchParams.get("window") ?? "5") as Minutes;
		url.searchParams.set("sort", "account");
		url.searchParams.delete("window");
		const response = await route.fetch({ url: url.toString() });
		const body = (await response.json()) as { users: ListedUser[]; total: number };
		for (const user of body.users) {
			const own = byUser.get(user.id);
			if (!user.workspace || !own) continue;
			user.workspace.usage = {
				windows: Object.fromEntries(
					WINDOWS.map((m) => {
						const cpu = own.cpu[m];
						const net = own.net[m];
						if (cpu === null || net === null) return [m, null];
						return [
							m,
							{
								seconds: Number(m) * 60,
								short: own.short?.includes(m) ?? false,
								cpuPercent: cpu,
								downMbit: net[0],
								upMbit: net[1],
							},
						];
					}),
				),
				storage: own.storage && {
					rootBytes: Math.round(0.5 * GIB),
					homeBytes: Math.round(0.3 * GIB),
					dockerBytes: Math.round(own.storage.docker * GIB),
					recoveryBytes: Math.round(0.2 * GIB),
					totalBytes: Math.round(own.storage.total * GIB),
					observedAt: new Date().toISOString(),
				},
			};
		}
		const key = (user: ListedUser): number => {
			const own = byUser.get(user.id);
			if (!own) return -1;
			if (sort === "cpu") return own.cpu[minutes] ?? -1;
			if (sort === "network") {
				const net = own.net[minutes];
				return net ? (net[0] ?? 0) + (net[1] ?? 0) : -1;
			}
			if (sort === "storage") return own.storage?.total ?? -1;
			return 0;
		};
		if (["cpu", "network", "storage"].includes(sort)) {
			body.users.sort((a, b) => key(b) - key(a));
		}
		await route.fulfill({ response, json: body });
	});
}

async function openUsage(page: Page, browser: Browser) {
	const seeded = await seedStudents(browser);
	const requests: string[] = [];
	await serveUsage(page, seeded.rows, requests);
	await openAdmin(page);
	await page.getByTestId("admin-filter-text").fill(seeded.word);
	await expect(page.getByTestId("admin-account-count")).toHaveText("3 accounts");
	const row = (who: Who) => seeded.rows.find((r) => r.who === who) as Row;
	const cell = (column: string, who: Who) =>
		page.getByTestId(`account-${column}-${row(who).id}`);
	return { ...seeded, requests, row, cell };
}

/** The shown names, top to bottom. */
async function order(page: Page, rows: Row[]): Promise<Who[]> {
	const ids = await page
		.locator("[data-testid^=account-row-]")
		.evaluateAll((els) => els.map((el) => el.getAttribute("data-testid") ?? ""));
	return ids.map((id) => rows.find((r) => id.endsWith(r.id))?.who as Who);
}

for (const scheme of SCHEMES) {
	test(`CPU, Network and Storage show the five-minute figures in their own columns (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		await page.setViewportSize({ width: 1600, height: 900 });
		const { cell } = await openUsage(page, browser);

		await expect(
			page
				.getByTestId("admin-accounts")
				.getByRole("columnheader")
				.filter({ hasText: /^(Workspace|CPU|Network|Storage|Activity)/ }),
		).toHaveText(["Workspace", "CPU, 5 min", "Network, 5 min", "Storage", "Activity"]);

		await expect(cell("cpu", "busy")).toHaveText("80%");
		await expect(cell("network", "busy")).toContainText("4.0 down, 1.0 up");
		await expect(cell("network", "steady")).toContainText("60.4 down, 3.2 up");
		await expect(cell("storage", "busy")).toHaveText("2.4 GiB (Docker 1.1)");
		await expect(cell("storage", "steady")).toHaveText("9.8 GiB (Docker 7.5)");

		// The table does not scroll sideways, and the cells are not cut off.
		const wrap = page.locator(".pk-users-wrap");
		expect(
			await wrap.evaluate((element) => element.scrollWidth - element.clientWidth),
		).toBeLessThanOrEqual(0);
		await page.screenshot({ path: `screenshots/users-usage-${scheme}.png` });
		await expectNoViolations(page);
	});
}

test("the window switch asks the server for 1, 5 or 15 minutes and shows that window", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { cell, requests } = await openUsage(page, browser);

	const switcher = page.getByLabel("Usage window");
	await expect(switcher).toHaveValue("5");
	await expect(switcher.locator("option")).toHaveText([
		"Last 1 minute",
		"Last 5 minutes",
		"Last 15 minutes",
	]);
	expect(requests.at(-1)).toContain("window=5");

	await switcher.selectOption("1");
	await expect(cell("cpu", "busy")).toHaveText("95%");
	await expect(cell("network", "steady")).toContainText("40.0 down, 2.0 up");
	expect(requests.at(-1)).toContain("window=1");

	await switcher.selectOption("15");
	await expect(cell("cpu", "busy")).toHaveText("20%");
	await expect(cell("network", "steady")).toContainText("90.0 down, 5.0 up");
	expect(requests.at(-1)).toContain("window=15");

	// Storage does not swing, so the window leaves it alone.
	await expect(cell("storage", "busy")).toHaveText("2.4 GiB (Docker 1.1)");
});

test("the usage window is remembered across a reload", async ({ page, browser }) => {
	await page.setViewportSize({ width: 1600, height: 900 });
	const { requests } = await openUsage(page, browser);
	const switcher = page.getByLabel("Usage window");
	await switcher.selectOption("15");
	requests.length = 0;
	await page.reload();
	await expect(page.getByLabel("Usage window")).toHaveValue("15");
	// The route also sees the pending-count request, which has no window.
	const lists = () => requests.filter((request) => request.includes("sort="));
	await expect.poll(() => lists().length).toBeGreaterThan(0);
	expect(lists().every((request) => request.includes("window=15"))).toBe(true);
});

/** The plain-text figure inside a usage cell; the pointer rests on it. */
const figureOf = (cell: Locator) => cell.locator(":scope > span").first();
/** The decorative tooltip: hidden from assistive technology, so found by class. */
const tooltip = (page: Page) => page.locator(".pk-tooltip");

test("hovering a CPU, Network or Storage figure lists its windows or volumes, one per line", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { cell } = await openUsage(page, browser);
	const tip = tooltip(page);

	await figureOf(cell("cpu", "busy")).hover();
	await expect(tip.locator("li")).toHaveText([
		"1 minute: 95%",
		"5 minutes: 80%",
		"15 minutes: 20%",
	]);
	await page.screenshot({ path: "screenshots/users-usage-hover-dark.png" });
	await page.mouse.move(700, 20, { steps: 8 });
	await expect(tip).toBeHidden();

	await figureOf(cell("network", "steady")).hover();
	await expect(tip.locator("li")).toHaveText([
		"1 minute: 40.0 down, 2.0 up",
		"5 minutes: 60.4 down, 3.2 up",
		"15 minutes: 90.0 down, 5.0 up",
		"Caps in force: 200 down, 10 up",
	]);
	await page.mouse.move(700, 20, { steps: 8 });
	await expect(tip).toBeHidden();

	await figureOf(cell("storage", "steady")).hover();
	await expect(tip.locator("li")).toHaveText([
		"Root: 0.5 GiB",
		"Home: 0.3 GiB",
		"Docker: 7.5 GiB",
		"Recovery: 0.2 GiB",
	]);
});

test("a figure is plain text: no tab stop, and its detail is hidden from a screen reader", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { cell } = await openUsage(page, browser);
	for (const column of ["cpu", "network", "storage"]) {
		const one = cell(column, "busy");
		await expect(one.getByRole("button")).toHaveCount(0);
		await expect(one.locator("[tabindex]")).toHaveCount(0);
	}
	await figureOf(cell("network", "busy")).hover();
	await expect(tooltip(page)).toHaveAttribute("aria-hidden", "true");
	// A screen reader finds no tooltip to read a second time, and the cell reads its figure once.
	await expect(page.getByRole("tooltip")).toHaveCount(0);
	await expect(figureOf(cell("network", "busy"))).toHaveAccessibleDescription("");
});

for (const scheme of SCHEMES) {
	test(`the detail panel gives every figure the hover does, as plain text a keyboard user reaches (${scheme})`, async ({
		page,
		browser,
	}) => {
		await page.emulateMedia({ colorScheme: scheme });
		await page.setViewportSize({ width: 1600, height: 900 });
		const seeded = await seedStudents(browser);
		const busy = seeded.rows.find((r) => r.who === "busy") as Row;
		// Busy was restarted two minutes ago, has no 15 minute figure yet, and its
		// upload counters are not readable over five minutes.
		await serveUsage(page, seeded.rows, [], {
			...FIGURES,
			busy: {
				...FIGURES.busy,
				cpu: { ...FIGURES.busy.cpu, "15": null },
				net: { ...FIGURES.busy.net, "5": [4, null], "15": null },
				short: ["1"],
			},
		});
		await openAdmin(page);
		const panel = await openDetail(page, busy.name, { readyRegion: "Resources" });
		const lines = (testId: string) => panel.getByTestId(testId).getByRole("listitem");

		await expect(lines("detail-cpu-windows")).toHaveText([
			"1 minute: 95% (shorter window)",
			"5 minutes: 80%",
			"15 minutes: not measured",
		]);
		await expect(lines("detail-network-windows")).toHaveText([
			"1 minute: 5.0 Mbit/s down, 1.0 Mbit/s up (shorter window)",
			"5 minutes: 4.0 Mbit/s down, up not measured",
			"15 minutes: not measured",
		]);
		await expect(lines("detail-disk-pool")).toHaveText([
			"Total: 2.4 GiB",
			"Root: 0.5 GiB",
			"Home: 0.3 GiB",
			"Docker: 1.1 GiB",
			"Recovery: 0.2 GiB",
		]);
		// Terms of their own, in the panel's list, and nothing to hover.
		for (const term of ["CPU by window", "Network by window", "Disk pool"]) {
			await expect(panel.locator("dt", { hasText: term })).toBeVisible();
		}
		await panel.getByTestId("detail-disk-pool").scrollIntoViewIfNeeded();
		await page.screenshot({ path: `screenshots/detail-usage-${scheme}.png` });
		await expectNoViolations(page);
	});
}

test("a window that a restart cut short is marked shorter", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const seeded = await seedStudents(browser);
	const restarted = seeded.rows.find((r) => r.who === "busy") as Row;
	const requests: string[] = [];
	// Busy was restarted two minutes ago: its 15 minute window covers two.
	await serveUsage(page, seeded.rows, requests, {
		...FIGURES,
		busy: { ...FIGURES.busy, short: ["15"] },
	});
	await openAdmin(page);
	await page.getByTestId("admin-filter-text").fill(seeded.word);
	await expect(page.getByTestId("admin-account-count")).toHaveText("3 accounts");
	const cpu = page.getByTestId(`account-cpu-${restarted.id}`);
	await expect(cpu).not.toContainText("Shorter window");
	await page.getByLabel("Usage window").selectOption("15");
	await expect(cpu).toHaveText("20%Shorter window");
	await expect(page.getByTestId(`account-network-${restarted.id}`)).toContainText(
		"shorter window",
	);
	await figureOf(cpu).hover();
	await expect(tooltip(page).locator("li")).toHaveText([
		"1 minute: 95%",
		"5 minutes: 80%",
		"15 minutes: 20% (shorter window)",
	]);
	await expectNoViolations(page);
});

test("sorting is the server's: each usage header sends its column and the window, heaviest first", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { rows, requests } = await openUsage(page, browser);

	await page.getByTestId("sort-cpu").click();
	await expect.poll(() => requests.at(-1)).toContain("sort=cpu&dir=descending");
	expect(requests.at(-1)).toContain("window=5");
	await expect.poll(() => order(page, rows)).toEqual(["busy", "steady", "stopped"]);
	await expect(
		page.getByTestId("sort-cpu").locator("xpath=ancestor::th"),
	).toHaveAttribute("aria-sort", "descending");
	// The sort is announced, politely.
	await expect(page.getByTestId("admin-sort-announce")).toContainText("CPU");

	// The window changes who is heaviest: over 15 minutes it is the steady one.
	await page.getByLabel("Usage window").selectOption("15");
	await expect.poll(() => requests.at(-1)).toContain("window=15");
	await expect.poll(() => order(page, rows)).toEqual(["steady", "busy", "stopped"]);

	// Network sorts by down plus up; the stopped workspace has none, so it comes last.
	await page.getByTestId("sort-network").click();
	await expect.poll(() => requests.at(-1)).toContain("sort=network&dir=descending");
	await expect.poll(() => order(page, rows)).toEqual(["steady", "busy", "stopped"]);

	// Storage sorts by total, and a stopped workspace has a figure to sort by.
	await page.getByTestId("sort-storage").click();
	await expect.poll(() => requests.at(-1)).toContain("sort=storage&dir=descending");
	await expect.poll(() => order(page, rows)).toEqual(["steady", "stopped", "busy"]);

	// A second press reverses the direction.
	await page.getByTestId("sort-storage").click();
	await expect.poll(() => requests.at(-1)).toContain("sort=storage&dir=ascending");
});

test("a stopped workspace has a dash for CPU and Network and still shows its storage", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { cell } = await openUsage(page, browser);

	for (const column of ["cpu", "network"]) {
		const dash = cell(column, "stopped").getByRole("img", { name: "Not running" });
		await expect(dash).toHaveText("—");
		// No figure to focus, so no empty tab stop.
		await expect(cell(column, "stopped").locator("[tabindex]")).toHaveCount(0);
	}
	await expect(cell("storage", "stopped")).toHaveText("6.5 GiB (Docker 3.1)");
	await page.screenshot({ path: "screenshots/users-usage-stopped-dark.png" });
});

test("the usage columns have help, and the usage headers sort from the keyboard", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	await openUsage(page, browser);

	const storageHelp = page.getByRole("button", { name: "About Storage" });
	await storageHelp.focus();
	await page.keyboard.press("Enter");
	await expect(
		page.getByText(/can add up to more than the pool really uses/).first(),
	).toBeAttached();
	await page.keyboard.press("Escape");

	// A header sorts from the keyboard.
	await page.getByTestId("sort-cpu").focus();
	await page.keyboard.press("Enter");
	await expect(
		page.getByTestId("sort-cpu").locator("xpath=ancestor::th"),
	).toHaveAttribute("aria-sort", "descending");
});

test("the usage columns step aside where the table is narrow, and nothing scrolls sideways at 320 px", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { cell, word, rows } = await openUsage(page, browser);
	await expect(cell("cpu", "busy")).toBeVisible();

	// A 1280 px window still has room for all nine columns, with no sideways scroll.
	await page.setViewportSize({ width: 1280, height: 800 });
	await expect(cell("storage", "busy")).toBeVisible();
	const wrap = page.locator(".pk-users-wrap");
	expect(
		await wrap.evaluate((element) => element.scrollWidth - element.clientWidth),
	).toBeLessThanOrEqual(0);

	// Between a phone and a wide window the nine columns do not fit whole: the three usage columns go first.
	await page.setViewportSize({ width: 1100, height: 800 });
	await expect(cell("cpu", "busy")).toBeHidden();
	await expect(cell("network", "busy")).toBeHidden();
	await expect(cell("storage", "busy")).toBeHidden();
	await expect(page.getByTestId("sort-cpu")).toBeHidden();
	await expect(page.getByTestId(`account-activity-${rows[0]?.id}`)).toBeVisible();
	await page.screenshot({ path: "screenshots/users-usage-narrow-dark.png" });

	await page.setViewportSize({ width: 1600, height: 900 });
	await page.getByTestId("admin-filter-text").fill(word);
	await expect(cell("cpu", "busy")).toBeVisible();
	await expectReflowAt320(page);
});

test("the CPU and Network headers say which window they show, and the switch announces its change", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	await openUsage(page, browser);
	const cpu = page.getByTestId("sort-cpu");
	const network = page.getByTestId("sort-network");
	await expect(cpu).toHaveText("CPU, 5 min");
	await expect(network).toHaveText("Network, 5 min");
	await expect(page.getByTestId("sort-storage")).toHaveText("Storage");

	const announce = page.getByTestId("admin-window-announce");
	await expect(announce).toHaveAttribute("aria-live", "polite");
	await expect(announce).toHaveText("");
	await page.getByLabel("Usage window").selectOption("15");
	await expect(cpu).toHaveText("CPU, 15 min");
	await expect(network).toHaveText("Network, 15 min");
	await expect(announce).toHaveText("Usage averaged over the last 15 minutes");

	// With the sort on CPU, the rows move too, and the words say so.
	await cpu.click();
	await page.getByLabel("Usage window").selectOption("1");
	await expect(announce).toHaveText("Usage averaged over the last 1 minute, re-sorted");
	// Storage does not depend on the window.
	await page.getByTestId("sort-storage").click();
	await page.getByLabel("Usage window").selectOption("5");
	await expect(announce).toHaveText("Usage averaged over the last 5 minutes");
});

test("a table too narrow for the usage columns drops a usage sort back to Account", async ({
	page,
	browser,
}) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	const { requests } = await openUsage(page, browser);
	await page.getByTestId("sort-cpu").click();
	await expect(
		page.getByTestId("sort-cpu").locator("xpath=ancestor::th"),
	).toHaveAttribute("aria-sort", "descending");

	// Below 56rem the usage columns are not drawn, so the sort no longer makes sense.
	await page.setViewportSize({ width: 1100, height: 800 });
	await expect(page.getByTestId("sort-cpu")).toBeHidden();
	await expect(
		page.getByTestId("sort-account").locator("xpath=ancestor::th"),
	).toHaveAttribute("aria-sort", "ascending");
	await expect(page.getByTestId("admin-sort-announce")).toHaveText(
		"Sorted by Account, ascending",
	);
	expect(requests.some((url) => url.includes("sort=account&dir=ascending"))).toBe(true);

	// Widening again does not bring the old sort back.
	await page.setViewportSize({ width: 1600, height: 900 });
	await expect(page.getByTestId("sort-cpu")).toBeVisible();
	await expect(
		page.getByTestId("sort-account").locator("xpath=ancestor::th"),
	).toHaveAttribute("aria-sort", "ascending");
});

test("a waiting invitation's three usage cells are named dashes", async ({ page }) => {
	await page.emulateMedia({ colorScheme: "dark" });
	await page.setViewportSize({ width: 1600, height: 900 });
	await openAdmin(page);
	const tag = randomUUID().slice(0, 8);
	const email = `usage-${tag}@example.edu`;
	// Invite sits in the More menu beside "Add user…".
	await page.getByRole("button", { name: "More", exact: true }).click();
	await page.getByRole("menuitem", { name: "Invite…" }).click();
	const dialog = page.getByRole("dialog", { name: "Invite someone" });
	await dialog.getByLabel("Name", { exact: true }).fill(`Waiting ${tag}`);
	await dialog.getByLabel("Email", { exact: true }).fill(email);
	await dialog.getByRole("button", { name: "Invite" }).click();
	await expect(dialog).toBeHidden();
	const row = page.getByTestId(`invitation-${email}`);
	await expect(row).toBeVisible();
	await expect(row.getByRole("img", { name: "Not signed in yet" })).toHaveCount(3);
});
