import { expect, type Page, test } from "@playwright/test";
import { workspaceInstanceName } from "../packages/contracts/dist/workspace-names.js";
import {
	loginAs,
	openAdmin,
	openDetail,
	openToggletip,
	query,
	routeApi,
	settledAxe,
	studentIn,
	WCAG_TAGS,
} from "./helpers";
import { expectTokenFill } from "./token-colour";

/**
 * The Health tab (SPEC.md §25.6). No worker runs in e2e, so each test writes
 * the `health_samples` rows the worker would. The tests share that table, so
 * they run one after another, and the "health" project in
 * playwright.config.ts runs one copy of the file at a time under
 * `--repeat-each`.
 */
test.describe.configure({ mode: "serial" });

const GIB = 1024 ** 3;

function sample(poolUsedGiB: number, metadataPercent: number | null = 12) {
	return {
		controller: { reachable: true, errorCode: null },
		host: {
			observedAt: new Date().toISOString(),
			loadAverage: [0.5, 0.4, 0.3],
			cpuCount: 4,
			memory: { usedBytes: 4 * GIB, totalBytes: 16 * GIB },
			pool: {
				name: "portikus",
				usedBytes: poolUsedGiB * GIB,
				totalBytes: 100 * GIB,
				metadataPercent,
			},
			profileLimits: { cpu: "2", memory: "4GiB", processes: "2000" },
			image: { fingerprint: "abcdef0123456789abcdef", serial: "2026.09.9" },
			instances: [],
		},
	};
}

async function seedSample(
	poolUsedGiB: number,
	minutesAgo: number,
	metadataPercent?: number | null,
): Promise<void> {
	await query(
		`insert into health_samples (observed_at, sample)
		 values (now() - make_interval(mins => $1), $2)`,
		[minutesAgo, JSON.stringify(sample(poolUsedGiB, metadataPercent))],
	);
}

/** A sample with host rates and a running count. */
async function seedPlatformSample(
	minutesAgo: number,
	reachable: boolean,
): Promise<void> {
	const base = sample(40);
	const value = reachable
		? {
				...base,
				host: {
					...base.host,
					rates: {
						cpuPercent: 37,
						netRxBytesPerSecond: 2 * 1024 * 1024,
						netTxBytesPerSecond: 1024 * 1024,
						diskReadBytesPerSecond: 512 * 1024,
						diskWriteBytesPerSecond: 256 * 1024,
					},
				},
				runningWorkspaces: 3,
			}
		: {
				controller: { reachable: false, errorCode: "CONTROLLER_UNAVAILABLE" },
				host: null,
				runningWorkspaces: 3,
			};
	await query(
		`insert into health_samples (observed_at, sample)
		 values (now() - make_interval(mins => $1), $2)`,
		[minutesAgo, JSON.stringify(value)],
	);
}

/** A sample whose host reports the shaping status file as read `secondsAgo` seconds before it. */
async function seedShapedSample(
	minutesAgo: number,
	secondsAgo: number,
	workspacesSentBytes: number,
): Promise<void> {
	const base = sample(40);
	const value = {
		...base,
		host: {
			...base.host,
			shaping: {
				observedAt: new Date(Date.now() - secondsAgo * 1000).toISOString(),
				classes: {
					workspaces: { rateMbit: 100, sentBytes: workspacesSentBytes, drops: 0 },
					tunnel: null,
				},
			},
		},
	};
	await query(
		`insert into health_samples (observed_at, sample)
		 values (now() - make_interval(mins => $1), $2)`,
		[minutesAgo, JSON.stringify(value)],
	);
}

async function openHealth(page: Page): Promise<void> {
	await loginAs(page, "carol");
	await page.goto("/admin/health");
	await expect(page.getByTestId("health")).toBeVisible({ timeout: 15_000 });
	await expect(page.getByTestId("health-trends")).toBeVisible();
}

function poolChart(page: Page) {
	return page.getByTestId("health-chart-pool");
}

/** The pool chart's X-axis and Y-axis labels, in drawing order. */
async function axisLabels(page: Page): Promise<string[]> {
	return poolChart(page).locator("svg text").allTextContents();
}

test.describe("admin health", () => {
	test.beforeEach(async () => {
		await query("delete from health_samples");
	});

	test.afterAll(async () => {
		await query("delete from health_samples");
	});

	test("the stat labels are set in the smallest type step, 12px", async ({ page }) => {
		await seedSample(40, 0);

		await openHealth(page);

		const labels = page.getByTestId("health-stats").locator(".pk-stat-label");
		await expect(labels.first()).toBeVisible();
		for (const label of await labels.all()) {
			await expect(label).toHaveCSS("font-size", "12px");
		}
	});

	test("a pool at 70 percent is flagged in words, and metadata use is shown", async ({
		page,
	}) => {
		await seedSample(70, 0, 30);

		await openHealth(page);

		await expect(page.getByTestId("health-pool")).toContainText("(70%)");
		await expect(page.getByTestId("health-pool-metadata")).toHaveText("30% used");
		await expect(page.getByTestId("health-pool-warning")).toHaveText(
			"Storage pool is over 70% full",
		);
	});

	test("metadata over 70 percent flags the pool even with data room", async ({
		page,
	}) => {
		await seedSample(20, 0, 75.4);

		await openHealth(page);

		await expect(page.getByTestId("health-pool")).toContainText("(20%)");
		await expect(page.getByTestId("health-pool-metadata")).toHaveText("75% used");
		await expect(page.getByTestId("health-pool-warning")).toHaveText(
			"Storage pool metadata is over 70% full",
		);
	});

	test("a pool at 85 percent is flagged, and the chart has a text alternative", async ({
		page,
	}) => {
		await seedSample(60, 30);
		await seedSample(85, 0);

		await openHealth(page);

		await expect(page.getByTestId("health-pool")).toContainText("(85%)");
		await expect(page.getByTestId("health-pool-warning")).toHaveText(
			"Storage pool is over 70% full",
		);
		await expect(page.getByTestId("health-memory-warning")).toHaveCount(0);
		await expect(page.getByTestId("health-worker-stale")).toHaveCount(0);
		await expect(page.getByTestId("health-image")).toContainText("2026.09.9");
		await expect(page.getByTestId("health-pool-warning")).toHaveAttribute(
			"data-tone",
			"warning",
		);
		await expect(
			page.getByRole("img", { name: /^Storage pool used, %: Now 85%, highest 85%\.$/ }),
		).toBeVisible();
	});

	for (const width of [1280, 1920]) {
		test(`at a glance the guard leads, the failures and the states share a row, and Platform spans the width below them, above the trends, at ${width} px`, async ({
			page,
		}) => {
			await page.setViewportSize({ width, height: 1000 });
			await seedSample(50, 0);
			await openHealth(page);

			const box = async (name: string) => {
				const found = await page
					.locator(`section[aria-labelledby="health-${name}-title"]`)
					.boundingBox();
				if (!found) throw new Error(`${name} has no box`);
				return found;
			};
			const [platform, counts, states, guard, glance] = await Promise.all(
				["platform", "counts", "states", "guard", "glance"].map((name) => box(name)),
			);
			if (!platform || !counts || !states || !guard || !glance)
				throw new Error("a card is missing");
			// The failures and the states share a row, each half the width.
			expect(counts.y).toBe(states.y);
			expect(states.x).toBeGreaterThan(counts.x + counts.width - 1);
			expect(Math.abs(states.width - counts.width)).toBeLessThanOrEqual(1);
			// The guard is the thing to act on, so it comes first, across the whole grid.
			expect(guard.y).toBeLessThan(counts.y);
			expect(guard.width).toBeCloseTo(glance.width, 0);
			// Platform takes the full width under them, so its figures stay on one line.
			const pair = Math.max(counts.y + counts.height, states.y + states.height);
			expect(platform.y).toBeGreaterThan(pair - 1);
			expect(platform.width).toBeCloseTo(glance.width, 0);
			expect(platform.width).toBeGreaterThan(2 * counts.width - 1);
			const tallest = Math.max(
				...[platform, counts, states, guard].map((card) => card.y + card.height),
			);
			const trends = await box("trends");
			expect(trends.y).toBeGreaterThan(tallest - 1);
			// At least two charts per row inside the Trends card.
			const pool = await poolChart(page).boundingBox();
			const memory = await page.getByTestId("health-chart-memory").boundingBox();
			expect(memory?.y).toBe(pool?.y);
		});
	}

	test("in a narrow frame the Diagnose button keeps its own width under the title", async ({
		page,
	}) => {
		await seedSample(50, 0);
		// The assistant reads as on, so the page offers Diagnose (SPEC.md section 20.5).
		await routeApi(page, "**/assistant/status", (route) =>
			route.fulfill({ json: { enabled: true, reason: null } }),
		);
		await page.setViewportSize({ width: 400, height: 800 });
		await page.emulateMedia({ colorScheme: "dark" });
		await openHealth(page);
		const diagnose = page.getByRole("button", {
			name: "Diagnose site health",
			exact: true,
		});
		await expect(diagnose).toBeVisible();
		const [button, main] = await Promise.all([
			diagnose.boundingBox(),
			page.getByTestId("admin-content").boundingBox(),
		]);
		expect(button?.width ?? 0).toBeLessThan((main?.width ?? 0) / 2);
		await page.screenshot({ path: "/tmp/epic69/fr2/shots/health-narrow-dark.png" });
		await page.emulateMedia({ colorScheme: "light" });
		await page.screenshot({ path: "/tmp/epic69/fr2/shots/health-narrow-light.png" });
		const results = await (await settledAxe(page))
			.withTags(WCAG_TAGS)
			.include(".pk-admin-head")
			.analyze();
		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
	});

	test("with nothing failed, the failures card says so and its zeros step back", async ({
		page,
	}) => {
		await seedSample(50, 0);
		await openHealth(page);
		const counts = page.getByTestId("health-counts");
		const none = page.getByTestId("health-counts-none");
		const anyFailure = await counts
			.locator("td")
			.evaluateAll((cells) => cells.some((cell) => cell.textContent !== "0"));
		// The line shows exactly when every count is zero; a non-zero count is bold.
		await expect(none).toHaveCount(anyFailure ? 0 : 1);
		// Its title says exactly that; a calm detail line follows.
		if (!anyFailure)
			await expect(none.locator("p").first()).toHaveText(
				"No failures in the last 24 hours",
			);
		const weights = await counts.locator("td").evaluateAll((cells) =>
			cells.map((cell) => ({
				zero: cell.textContent === "0",
				weight: getComputedStyle(cell).fontWeight,
			})),
		);
		for (const cell of weights) expect(cell.weight).toBe(cell.zero ? "400" : "600");
	});

	test("at 1024 px nothing overflows, and the axis text is 12 px and inside the chart", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1024, height: 900 });
		await seedPlatformSample(1, true);
		await seedPlatformSample(0, true);
		await openHealth(page);

		for (const name of ["platform", "guard", "counts", "states"]) {
			const card = page.locator(`section[aria-labelledby="health-${name}-title"]`);
			const fits = await card.evaluate((el) => el.scrollWidth <= el.clientWidth);
			expect(fits, `${name} fits its card`).toBe(true);
		}
		const network = page.getByTestId("health-chart-network");
		await expect(network.locator("figcaption")).toHaveText(
			"Network on the default interface, MB/s",
		);
		const labels = await network.locator('svg text[data-axis="y"]').allTextContents();
		expect(labels).toEqual(["0", "0.5", "1", "1.5", "2"]);
		const inside = await network.locator("svg[role=img]").evaluate((svg) => {
			const frame = svg.getBoundingClientRect();
			return [...svg.querySelectorAll("text")].every((text) => {
				const box = text.getBoundingClientRect();
				const size = Number.parseFloat(getComputedStyle(text).fontSize);
				return (
					box.left >= frame.left - 0.5 && box.right <= frame.right + 0.5 && size >= 12
				);
			});
		});
		expect(inside).toBe(true);
		// Drawn at its real width, so 12 px text stays 12 px on screen.
		const scale = await network.locator("svg[role=img]").evaluate((svg) => {
			const view = (svg as SVGSVGElement).viewBox.baseVal.width;
			return svg.getBoundingClientRect().width / view;
		});
		expect(scale).toBeCloseTo(1, 1);
	});

	test("a chart with no samples shows one line and no axis", async ({ page }) => {
		// A sample without host rates: CPU, network and disk have none.
		await seedSample(50, 0);
		await openHealth(page);

		const cpu = page.getByTestId("health-chart-cpu");
		await expect(cpu.getByTestId("health-chart-cpu-summary")).toHaveText(
			"No samples in this range.",
		);
		await expect(cpu.locator("svg")).toHaveCount(0);
		await expect(page.getByTestId("health-chart-cpu-plot")).toHaveCount(0);
	});

	test("the trend groups start open, and a closed group stays closed after a reload", async ({
		page,
	}) => {
		await seedSample(50, 0);
		await openHealth(page);

		const groups = ["Host", "Workspaces", "API", "Events"];
		for (const name of groups) {
			const heading = page.getByRole("heading", { level: 4, name, exact: true });
			await expect(heading).toBeVisible();
		}
		const host = page.getByTestId("health-group-host");
		await expect(host).toHaveAttribute("open", "");
		await host.locator("summary").focus();
		await page.keyboard.press("Enter");
		await expect(host).not.toHaveAttribute("open");
		await expect(poolChart(page)).toHaveCount(0);

		await page.reload();
		await expect(page.getByTestId("health-trends")).toBeVisible({ timeout: 15_000 });
		await expect(page.getByTestId("health-group-host")).not.toHaveAttribute("open");
		await expect(page.getByTestId("health-group-api")).toHaveAttribute("open", "");

		await page.getByTestId("health-group-host").locator("summary").click();
		await expect(poolChart(page)).toBeVisible();
	});

	test("switching the range changes the axis and the summary, and is remembered", async ({
		page,
	}) => {
		await seedSample(95, 2 * 24 * 60);
		await seedSample(40, 30);
		await seedSample(85, 0);
		await openHealth(page);

		await expect(page.getByRole("button", { name: "1 day" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await expect(poolChart(page).getByTestId("health-chart-pool-summary")).toHaveText(
			"Now 85%, highest 85%.",
		);
		const dayLabels = await axisLabels(page);

		await page.getByRole("button", { name: "7 days" }).click();
		await expect(poolChart(page).getByTestId("health-chart-pool-summary")).toHaveText(
			"Now 85%, highest 95%.",
		);
		const weekLabels = await axisLabels(page);
		expect(weekLabels).not.toEqual(dayLabels);
		// Weekday and date, not clock times.
		expect(weekLabels.some((label) => label.includes(":"))).toBe(false);

		await page.getByRole("button", { name: "1 hour" }).click();
		await expect(page.getByRole("button", { name: "1 hour" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await expect.poll(() => axisLabels(page)).not.toEqual(dayLabels);

		await page.reload();
		await expect(page.getByTestId("health-trends")).toBeVisible({ timeout: 15_000 });
		await expect(page.getByRole("button", { name: "1 hour" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
	});

	/** SPEC.md section 25.6, 25.8: the range's four buttons show whole at their real size, in both themes. */
	for (const colorScheme of ["dark", "light"] as const) {
		test(`the Trends range buttons are not clipped (${colorScheme})`, async ({
			page,
		}) => {
			await seedSample(40, 0);
			await page.emulateMedia({ colorScheme });
			await openHealth(page);

			const range = page.getByRole("group", { name: "Time range" });
			await expect(range).toBeVisible();
			const buttons = await range.getByRole("button").all();
			expect(buttons).toHaveLength(4);
			const frame = await range.boundingBox();
			for (const button of buttons) {
				const box = await button.boundingBox();
				const label = await button.textContent();
				expect(
					box?.height ?? 0,
					`${label} is at least 24 px high`,
				).toBeGreaterThanOrEqual(24);
				expect(
					box?.x ?? 0,
					`${label} starts inside the control`,
				).toBeGreaterThanOrEqual((frame?.x ?? 0) - 1);
				expect(
					(box?.x ?? 0) + (box?.width ?? 0),
					`${label} ends inside the control`,
				).toBeLessThanOrEqual((frame?.x ?? 0) + (frame?.width ?? 0) + 1);
				expect(
					(box?.y ?? 0) + (box?.height ?? 0),
					`${label} ends inside the control`,
				).toBeLessThanOrEqual((frame?.y ?? 0) + (frame?.height ?? 0) + 1);
			}
			// Nothing inside the control is cut off.
			expect(
				await range.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
				"the control's contents fit its width",
			).toBe(true);
			expect(
				await range.evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
				"the control's contents fit its height",
			).toBe(true);
			await range.screenshot({ path: `screenshots/health-range-${colorScheme}.png` });
		});
	}

	test("the chart's readout works from the keyboard", async ({ page }) => {
		// Two samples, so the bucket before the newest has data even when the
		// page loads just after a minute boundary.
		await seedSample(42, 1);
		await seedSample(42, 0);
		await openHealth(page);
		await page.getByRole("button", { name: "1 hour" }).click();
		// Wait for the 1-hour data, not the previous range kept on screen.
		await expect(page.getByTestId("health-trends")).toHaveAttribute(
			"aria-busy",
			"false",
		);
		await expect(
			page.getByTestId("health-chart-pool").locator("svg text"),
		).toContainText([/:/]);

		const plot = page.getByRole("application", {
			name: "Storage pool used, %, use the left and right arrow keys to read values",
		});
		await plot.focus();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowLeft");
		await expect(page.getByTestId("health-chart-pool-readout")).toHaveText(/, 42%$/);
		await page.keyboard.press("Home");
		await expect(page.getByTestId("health-chart-pool-readout")).toHaveText(
			/, no data$/,
		);
		await page.keyboard.press("ArrowRight");
		await expect(page.getByTestId("health-chart-pool-cursor")).toHaveCount(1);
	});

	for (const colorScheme of ["light", "dark"] as const) {
		test(`the tab has no automatic violations (${colorScheme})`, async ({ page }) => {
			await page.emulateMedia({ colorScheme });
			await seedSample(85, 0);
			await openHealth(page);
			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		});

		test(`the package update notice has no automatic violations (${colorScheme})`, async ({
			page,
		}) => {
			await page.emulateMedia({ colorScheme });
			await seedSample(50, 0);
			// The report is real apart from the notice, which the daily check would set.
			await routeApi(page, "**/admin/health", async (route) => {
				const response = await route.fetch();
				const report = await response.json();
				await route.fulfill({
					response,
					json: {
						...report,
						packageUpdate: { installed: "0.1.695", available: "0.1.700" },
					},
				});
			});
			await openHealth(page);
			await expect(page.getByTestId("health-package-update")).toContainText(
				"Portikus 0.1.700 is available",
			);
			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		});

		test(`the intro and an open help tip have no automatic violations (${colorScheme})`, async ({
			page,
		}) => {
			await page.emulateMedia({ colorScheme });
			await seedSample(85, 0);
			await openHealth(page);
			await expect(page.getByTestId("intro-admin-health")).toBeVisible();
			await page.getByRole("button", { name: "About Storage pool" }).click();
			await expect(openToggletip(page)).toBeVisible();
			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		});
	}

	test("the intro shows its lead, opens from the keyboard to link to Help, and each help tip opens from the keyboard", async ({
		page,
	}) => {
		await seedSample(50, 0);
		await openHealth(page);

		const intro = page.getByTestId("intro-admin-health");
		await expect(intro.locator("p").first()).toHaveText(
			"How the platform is doing right now and over time.",
		);
		// The rest starts closed, so the figures sit near the top.
		const more = intro.getByRole("link", { name: /More in Help/ });
		await expect(more).toBeHidden();
		await intro.locator("summary").focus();
		await page.keyboard.press("Enter");
		await expect(intro).toContainText("Look here first when students report slow");
		await expect(more).toHaveAttribute("href", "/admin/help#admin-health");
		await expect(more).toBeVisible();

		const tips: [string, RegExp][] = [
			["Agents answering", /Fewer answering than running/],
			["Load average", /Above the CPU count means work is waiting/],
			["Storage pool", /warns at 70% full, and at 90% new workspaces are refused/],
			["Pool metadata", /It can fill before the data does/],
			["Workspace limits", /unless its panel on the Users tab sets its own/],
		];
		for (const [label, text] of tips) {
			const button = page.getByRole("button", { name: `About ${label}` });
			await button.focus();
			await page.keyboard.press("Enter");
			await expect(openToggletip(page)).toContainText(text);
			await page.keyboard.press("Escape");
			await expect(openToggletip(page)).toHaveCount(0);
			await expect(button).toBeFocused();
		}
	});

	test("a sample 3 minutes old shows Worker not reporting", async ({ page }) => {
		await seedSample(50, 3);

		await openHealth(page);

		const banner = page.getByTestId("health-worker-stale");
		await expect(banner).toContainText("Worker not reporting.");
		await expect(banner).toContainText("3 minutes ago");
		await expect(page.getByTestId("health-pool-warning")).toHaveCount(0);
		// A warning fill in both themes, not a plain card.
		for (const colorScheme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme });
			await expectTokenFill(banner, "--status-warning-soft");
			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		}
	});

	test("the Platform card shows upload shaping use against its rate, off for a class that is off, and nothing without it", async ({
		page,
	}) => {
		await seedSample(40, 0);
		await openHealth(page);
		await expect(page.getByTestId("health-pool-metadata")).toBeVisible();
		await expect(page.getByTestId("health-shaping-workspaces")).toHaveCount(0);
		await expect(page.getByTestId("health-shaping-tunnel")).toHaveCount(0);

		await query("delete from health_samples");
		// 7.5 MB over the 60 seconds between the readings is 1 Mbit/s.
		await seedShapedSample(1, 70, 10_000_000);
		await seedShapedSample(0, 10, 17_500_000);
		await page.reload();
		await expect(page.getByTestId("health-shaping-workspaces")).toHaveText(
			"1.0 of 100 Mbit/s",
		);
		await expect(page.getByTestId("health-shaping-tunnel")).toHaveText("off");
		await expect(
			page.getByRole("term").filter({ hasText: "Workspace uploads" }),
		).toBeVisible();

		for (const colorScheme of ["dark", "light"] as const) {
			await page.emulateMedia({ colorScheme });
			const results = await (await settledAxe(page)).withTags(WCAG_TAGS).analyze();
			expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
		}
	});

	test("the platform charts show availability, running count, CPU, network and disk", async ({
		page,
	}) => {
		for (let minutes = 0; minutes <= 9; minutes++)
			await seedPlatformSample(minutes, true);
		for (const minutes of [20, 21, 22]) await seedPlatformSample(minutes, false);
		await openHealth(page);
		await page.getByRole("button", { name: "1 hour" }).click();
		await expect(page.getByTestId("health-trends")).toHaveAttribute(
			"aria-busy",
			"false",
		);

		await expect(page.getByTestId("health-chart-availability-summary")).toHaveText(
			"Samples in 13 of 60 minutes; controller unreachable for 3.",
		);
		const strip = page.getByTestId("health-chart-availability");
		await expect(strip.locator("[data-part=outage]")).toHaveCount(3);
		await expect(
			strip.getByText("Controller unreachable", { exact: true }),
		).toBeVisible();
		// Outages carry a pattern, not only a colour.
		await expect(strip.locator("[data-part=outage]").first()).toHaveCSS(
			"fill",
			/url\(/,
		);
		await expect(page.getByTestId("health-chart-running-summary")).toHaveText(
			"Now 3, highest 3.",
		);
		await expect(page.getByTestId("health-chart-cpu-summary")).toHaveText(
			"Now 37%, highest 37%.",
		);
		await expect(page.getByTestId("health-chart-network-summary")).toHaveText(
			"In: Now 2 MB/s, highest 2 MB/s. Out: Now 1 MB/s, highest 1 MB/s.",
		);
		await expect(page.getByTestId("health-chart-disk-summary")).toHaveText(
			"Read: Now 512 KB/s, highest 512 KB/s. Write: Now 256 KB/s, highest 256 KB/s.",
		);
		await expect(
			page.getByTestId("health-chart-network").locator("figcaption"),
		).toHaveText("Network on the default interface, MB/s");
		// A missing sample is a quiet dot; red is kept for the controller being down.
		await expect(strip.locator("[data-part=gap]").first()).toBeVisible();
		await expect(strip.locator("#health-strip-gap circle")).toHaveClass(
			"fill-ink-faint",
		);
		const [gapFill, outageFill] = await strip.evaluate((el) => [
			getComputedStyle(el.querySelector("#health-strip-gap circle") as Element).fill,
			getComputedStyle(el.querySelector("#health-strip-outage rect") as Element).fill,
		]);
		expect(gapFill).not.toBe(outageFill);

		const cpu = page.getByRole("application", {
			name: "Host CPU used, %, use the left and right arrow keys to read values",
		});
		await cpu.focus();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowLeft");
		await expect(page.getByTestId("health-chart-cpu-readout")).toHaveText(/, 37%$/);

		await page
			.getByRole("application", {
				name: "Sampling and controller availability, % of minutes, use the left and right arrow keys to read values",
			})
			.focus();
		await page.keyboard.press("End");
		await page.keyboard.press("ArrowLeft");
		await expect(page.getByTestId("health-chart-availability-readout")).toHaveText(
			/, samples in 1 of 1 minutes, controller unreachable for 0$/,
		);
	});

	test("a rebuild clears Old image on the account row and the detail panel before the next sample", async ({
		page,
		browser,
	}) => {
		const student = await studentIn(browser, "Imagetag");
		const instance = workspaceInstanceName(student.workspaceId);
		const oldPrint = "0ld0ld0ld0ld0ld0ld0ld";
		const newPrint = "ne0ne0ne0ne0ne0ne0ne0";
		// The workspace row changed an hour ago; the worker's last sample came after.
		await query(
			`update workspaces set incus_instance_name = $2, image_version = $3,
			 updated_at = now() - interval '1 hour' where id = $1`,
			[student.workspaceId, instance, oldPrint],
		);
		const lastSample = sample(40);
		lastSample.host.observedAt = new Date(Date.now() - 30_000).toISOString();
		lastSample.host.image = { fingerprint: newPrint, serial: "2026.09.13" };
		lastSample.host.instances = [
			{ name: instance, imageFingerprint: oldPrint, imageSerial: "2026.09.12" },
		];
		await query(
			`insert into health_samples (observed_at, sample)
			 values (now() - interval '30 seconds', $1)`,
			[JSON.stringify(lastSample)],
		);

		await openAdmin(page);
		// The list shows 50 accounts a page; a shared run has hundreds.
		await page.getByTestId("admin-filter-text").fill(student.name);
		const tag = page.getByTestId(`account-image-${student.userId}`);
		await expect(tag).toHaveText("Old image");
		const panel = await openDetail(page, student.name);
		await expect(panel.getByText("2026.09.12 · older")).toBeVisible();

		// Play the worker's rebuild: it records the new image and touches the row.
		// No new health sample is written, so the one above still names the old image.
		await query(
			"update workspaces set image_version = $2, updated_at = now() where id = $1",
			[student.workspaceId, newPrint],
		);
		await expect(tag).toHaveCount(0, { timeout: 10_000 });
		await expect(panel.getByText(`${newPrint.slice(0, 12)} · current`)).toBeVisible({
			timeout: 10_000,
		});
	});
});
