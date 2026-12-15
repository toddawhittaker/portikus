import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** The WCAG levels every axe scan checks: 2.0, 2.1 and 2.2 AA (SPEC.md 25.8). */
export const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];

/**
 * An axe builder for the page once every finite CSS transition and animation
 * has finished. Axe reads computed colours, so a dialog opening or a theme
 * changing mid-scan reports intermediate colours as contrast failures.
 */
export async function settledAxe(page: Page): Promise<AxeBuilder> {
	await page.waitForFunction(() =>
		document
			.getAnimations()
			.every(
				(a) =>
					a.playState !== "running" ||
					a.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY,
			),
	);
	return new AxeBuilder({ page });
}

/** Scan the page, or only the given selectors, and expect no WCAG violations. */
export async function expectNoViolations(
	page: Page,
	...include: string[]
): Promise<void> {
	let builder = (await settledAxe(page)).withTags(WCAG_TAGS);
	for (const selector of include) builder = builder.include(selector);
	const results = await builder.analyze();
	expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

/**
 * Scroll the admin pane back to its top, for a scan taken after a save or an
 * opened panel moved it. Where the pane stops, a "More about" toggle can sit
 * half under the sticky "On this page" links, and axe reports that as an
 * obscured target; the scan is meant for the layout, not for where the scroll
 * ended. `expectNoViolations` does not do this itself, because other specs
 * scan at a chosen scroll position on purpose.
 */
export async function scrollAdminToTop(page: Page): Promise<void> {
	await page.getByTestId("page-admin").evaluate((main) => {
		main.scrollTop = 0;
	});
}

/**
 * Narrow the window to 320 px, the width of a 1280 px window at 400% zoom,
 * and expect neither the page nor its <main> to scroll sideways (WCAG 1.4.10).
 */
export async function expectReflowAt320(page: Page): Promise<void> {
	await page.setViewportSize({ width: 320, height: 640 });
	const overflow = await page.evaluate(() => {
		const root = document.documentElement;
		const main = document.querySelector("main");
		return {
			page: root.scrollWidth - root.clientWidth,
			main: main ? main.scrollWidth - main.clientWidth : 0,
		};
	});
	expect(overflow).toEqual({ page: 0, main: 0 });
}

/** The WCAG 2 contrast ratio between two rgb() colours. */
export function contrast(first: string, second: string): number {
	const luminance = (colour: string) => {
		const [r, g, b] = (colour.match(/[\d.]+/g) ?? []).slice(0, 3).map((part) => {
			const channel = Number(part) / 255;
			return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
		});
		return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
	};
	const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
	return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}
