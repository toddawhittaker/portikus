import { expect, type Page, test } from "@playwright/test";
import {
	createProject,
	createStudent,
	expectConnected,
	newTerminal,
	projectIds,
	terminalIds,
	workspacePath,
	workTabs,
} from "./helpers";
import { FAKE_AGENT_URL } from "./ports";

/**
 * A link in terminal output goes through one policy whether xterm found it in
 * the text or a program attached it with OSC 8 (SPEC.md §14.9, §24.2).
 * Loopback opens the authenticated preview route, a public address opens a
 * new tab, and anything else does nothing. The fake workspace agent prints
 * whatever bytes a test posts, escape sequences included.
 */

const REFUSED_LINK_MESSAGE = "Portikus does not open this address.";
const ESC = "\u001b";

/** `text` as a hyperlink to `url`, written the way programs write OSC 8. */
function osc8(url: string, text: string): string {
	return `${ESC}]8;;${url}${ESC}\\${text}${ESC}]8;;${ESC}\\`;
}

function rowsOf(page: Page, terminalId: string) {
	return page.locator(`[data-testid=terminal-pane-${terminalId}] .xterm-rows`);
}

async function openWithTerminal(page: Page, workspaceId: string): Promise<string> {
	const project = await createProject(workspaceId, { name: "Terminal Links" });
	await page.goto(workspacePath(workspaceId, project.id));
	await expect(workTabs(page)).toBeVisible({ timeout: 15_000 });
	await newTerminal(page);
	await expect(page.getByRole("tab", { name: "Terminal 1" })).toBeVisible();
	const [id] = await terminalIds(workspaceId);
	if (!id) throw new Error("the terminal row was not created");
	await expectConnected(page, id);
	return id;
}

/** Put lines on screen once the agent has this browser attached to receive them. */
async function print(page: Page, terminalId: string, lines: string[], last: string) {
	await expect
		.poll(async () => {
			const response = await fetch(
				`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/attachments`,
			);
			return ((await response.json()) as { attachments: number }).attachments;
		})
		.toBeGreaterThan(0);
	const response = await fetch(
		`${FAKE_AGENT_URL}/__test/terminals/${terminalId}/output`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ lines }),
		},
	);
	if (!response.ok) throw new Error(`could not print lines: ${response.status}`);
	await expect(rowsOf(page, terminalId)).toContainText(last, { timeout: 15_000 });
}

/** Hover, then click, a run of text in the terminal; xterm links need the hover. */
async function clickTerminalText(page: Page, text: string): Promise<void> {
	const box = await page.evaluate((needle) => {
		const rows = document.querySelector(".pk-termgroup:not([hidden]) .xterm-rows");
		if (!rows) return null;
		// A row's text can be split over several nodes, so search the row's own text.
		for (const row of rows.children) {
			const texts: Text[] = [];
			const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				texts.push(node as Text);
			}
			const whole = texts.map((node) => node.data).join("");
			const index = whole.indexOf(needle);
			if (index < 0) continue;
			const at = (offset: number): { node: Text; offset: number } => {
				let left = offset;
				for (const node of texts) {
					if (left <= node.data.length) return { node, offset: left };
					left -= node.data.length;
				}
				const last = texts[texts.length - 1] as Text;
				return { node: last, offset: last.data.length };
			};
			const from = at(index);
			const to = at(index + needle.length);
			const range = document.createRange();
			range.setStart(from.node, from.offset);
			range.setEnd(to.node, to.offset);
			const rect = range.getBoundingClientRect();
			return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
		}
		return null;
	}, text);
	if (!box) throw new Error(`"${text}" is not on screen in the terminal`);
	await page.mouse.move(box.x, box.y);
	await page.mouse.move(box.x, box.y);
	await page.mouse.click(box.x, box.y);
}

test.beforeEach(async ({ context }) => {
	// Nothing leaves the machine: a public address answers from here.
	await context.route("**://*.invalid/**", (route) =>
		route.fulfill({ status: 200, contentType: "text/html", body: "<p>ok</p>" }),
	);
});

test("an OSC 8 link and a printed URL to loopback both open the preview route", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const terminalId = await openWithTerminal(page, student.workspaceId);
	await print(
		page,
		terminalId,
		[
			osc8("http://localhost:3001/hidden", "OSC-LOOPBACK"),
			"http://localhost:3002/plain",
		],
		"3002/plain",
	);

	await clickTerminalText(page, "OSC-LOOPBACK");
	await expect(page.getByTestId("tab-preview:3001")).toBeVisible({ timeout: 15_000 });
	await page.getByRole("tab", { name: "Terminal 1" }).click();
	await clickTerminalText(page, "http://localhost:3002/plain");
	await expect(page.getByTestId("tab-preview:3002")).toBeVisible({ timeout: 15_000 });

	// The route is the authenticated one inside the app, not a new window.
	const [project] = await projectIds(student.workspaceId);
	await expect(page).toHaveURL(
		`/workspaces/${student.workspaceId}/projects/${project}`,
	);
	expect(context.pages()).toHaveLength(1);
});

test("an OSC 8 link and a printed URL to a public address both open a new tab", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const terminalId = await openWithTerminal(page, student.workspaceId);
	await print(
		page,
		terminalId,
		[
			osc8("https://osc.example.invalid/docs", "OSC-PUBLIC"),
			"https://plain.example.invalid/docs",
		],
		"plain.example.invalid/docs",
	);
	const workspaceUrl = page.url();

	for (const [text, url] of [
		["OSC-PUBLIC", "https://osc.example.invalid/docs"],
		["https://plain.example.invalid/docs", "https://plain.example.invalid/docs"],
	] as const) {
		const opened = context.waitForEvent("page");
		await clickTerminalText(page, text);
		const tab = await opened;
		expect(tab.url()).toBe(url);
		// noopener: the new tab cannot reach back into the app.
		expect(await tab.evaluate(() => window.opener)).toBeNull();
		await tab.close();
	}
	expect(page.url()).toBe(workspaceUrl);
});

test("links the policy refuses do nothing, whether OSC 8 or printed", async ({
	page,
	context,
}) => {
	const student = await createStudent(context);
	const terminalId = await openWithTerminal(page, student.workspaceId);
	const refused = [
		["OSC-FTP", "ftp://files.example.invalid/x"],
		["OSC-PRIVATE", "http://192.168.1.5/admin"],
		["OSC-USERINFO", "https://github.com@evil.example.invalid/"],
	] as const;
	await print(
		page,
		terminalId,
		[
			...refused.map(([label, url]) => osc8(url, label)),
			"http://192.168.1.5/printed",
			"ftp://files.example.invalid/printed",
		],
		"192.168.1.5/printed",
	);
	const workspaceUrl = page.url();

	for (const text of [
		...refused.map(([label]) => label),
		"http://192.168.1.5/printed",
	]) {
		await clickTerminalText(page, text);
		// xterm.js does not make a non-web OSC 8 address a link, so that click
		// never reaches the policy. Every other click that goes nowhere says
		// so, politely, rather than seeming broken.
		if (text === "OSC-FTP") continue;
		await expect(
			page.getByRole("status").filter({ hasText: REFUSED_LINK_MESSAGE }).first(),
		).toBeVisible();
	}
	// Real time on purpose: nothing should open, so there is no event to wait
	// for. Give a wrongly opened tab or navigation time to show up.
	await page.waitForTimeout(1000);
	expect(context.pages()).toHaveLength(1);
	expect(page.url()).toBe(workspaceUrl);
	await expect(page.getByTestId(/^tab-preview:/)).toHaveCount(0);
});
