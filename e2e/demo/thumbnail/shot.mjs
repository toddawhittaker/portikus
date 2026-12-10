// Renders the video's YouTube thumbnail, thumb.html, to
// docs/video/portikus-thumbnail.png at 1280 x 720. Run from the repository
// root: node e2e/demo/thumbnail/shot.mjs
import { join } from "node:path";
import { chromium } from "@playwright/test";

const here = import.meta.dirname;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.goto(`file://${join(here, "thumb.html")}`);
await page.evaluate(() => document.fonts.ready);
await page.waitForTimeout(300);
await page.screenshot({
	path: join(here, "..", "..", "..", "docs", "video", "portikus-thumbnail.png"),
});
await browser.close();
