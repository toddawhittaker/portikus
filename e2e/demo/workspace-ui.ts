// The Portikus controls the walk-through scenes share, found by role and
// name as the e2e tests find them, and the waits that go with them.
import type { Locator, Page } from "@playwright/test";
import type { Director } from "./director";

export const statusBar = (p: Page) => p.getByTestId("status-bar");
export const projectsNav = (p: Page) => p.getByRole("navigation", { name: "Projects" });
export const rightTab = (p: Page, name: string) =>
	p.getByRole("tablist", { name: /^Files, checks/ }).getByRole("tab", { name });
export const fileTree = (p: Page) => p.getByRole("tree", { name: /^Files in / });
export const treeItem = (p: Page, name: string) =>
	fileTree(p).getByRole("treeitem", {
		name: new RegExp(`^${name.replace(".", "\\.")} `),
	});
export const terminalRows = (p: Page) =>
	p.locator(".pk-termgroup:not([hidden]) .xterm-rows");

// Waits until some terminal on screen shows the pattern.
export async function termShows(p: Page, re: RegExp, timeout: number) {
	const until = Date.now() + timeout;
	for (;;) {
		const texts = await terminalRows(p).allInnerTexts();
		if (texts.some((t) => re.test(t))) return;
		if (Date.now() > until)
			throw new Error(
				`no terminal showed ${re}:\n${texts.join("\n---\n").slice(-1500)}`,
			);
		await p.waitForTimeout(250);
	}
}

// Types a command into the focused terminal and runs it.
export async function run(d: Director, command: string) {
	await d.keys(command, 55);
	await d.wait(300);
	await d.page.keyboard.press("Enter");
}

// The last line of the terminal that has the keyboard focus.
const lastLine = async (p: Page) => {
	const rows = await p
		.locator(".pk-term:focus-within .xterm-rows > div")
		.allTextContents();
	const text = rows.join("\n");
	return (
		text
			.split("\n")
			.map((l) => l.replace(/\u00a0/g, " ").trimEnd())
			.filter(Boolean)
			.pop() ?? ""
	);
};
const idlePrompt = /^student@riley:~[^$]*\$$/;

// Runs a command and waits for the shell's next empty prompt, sped up when slow.
export async function runToPrompt(d: Director, command: string, timeout = 180_000) {
	await run(d, command);
	await d.wait(700);
	const until = Date.now() + timeout;
	const back = async () => {
		while (!idlePrompt.test(await lastLine(d.page))) {
			if (Date.now() > until)
				throw new Error(
					`${command} did not finish; the terminal ends:\n${await lastLine(d.page)}`,
				);
			await d.page.waitForTimeout(250);
		}
	};
	await d.wait(500);
	if (!idlePrompt.test(await lastLine(d.page))) await d.fast(back);
}

// Opens a file from the Files tree, opening the folders on its path first.
export async function openFile(d: Director, path: string, ms?: number) {
	const parts = path.split("/");
	for (const [i, name] of parts.entries()) {
		const item = treeItem(d.page, name);
		if (i < parts.length - 1 && (await item.getAttribute("aria-expanded")) === "true")
			continue;
		await d.click(item, ms);
		await d.wait(600);
	}
}

// The app runs in a frame inside the preview's own frame.
export const previewFrame = (p: Page) =>
	p
		.locator('iframe[title^="Preview of port"]')
		.filter({ visible: true })
		.first()
		.contentFrame()
		.locator("iframe")
		.contentFrame();
export const chat = (p: Page) =>
	p.locator("[data-testid^='chat-view-']").filter({ visible: true }).first();
export const workTab = (p: Page, name: string | RegExp) =>
	p.getByRole("tablist", { name: /^Open tabs in / }).getByRole("tab", { name });

// Zooms the last terminal pane on screen out by some 10% steps.
export async function zoomOut(d: Director, steps: number) {
	const button = d.page.getByRole("button", { name: /^Zoom Terminal \d+ out$/ }).last();
	for (let i = 0; i < steps; i++) {
		await d.click(button, i === 0 ? 650 : 200);
		await d.wait(350);
	}
}

export const editor = (p: Page) =>
	p.locator(".monaco-editor").filter({ visible: true }).first();

// One Claude Code turn in the chat, sped up while Claude works. A permission
// card plays at normal speed and is answered: a plan with "Yes, and accept
// edits", anything else with "Allow once". Fails if Claude asks a question,
// or is still at it after `minutes`, or `done` never holds once it stops.
export async function claudeTurn(
	d: Director,
	what: string,
	done: () => Promise<boolean>,
	// Called as each card appears, before it is answered, such as to start a
	// beat. Returning true keeps the card up until that beat has finished.
	onCard?: (card: { plan: boolean; text: string }) => Promise<boolean | undefined>,
	// The option to choose if Claude asks a question; without one, a question fails the scene.
	answer?: string,
	minutes = 6,
) {
	const p = d.page;
	const view = chat(p);
	const stop = view.getByTestId("chat-composer-stop");
	const card = view
		.getByTestId("chat-permission-card")
		.filter({ visible: true })
		.first();
	const question = view.getByTestId("chat-question-card").filter({ visible: true });
	const until = Date.now() + minutes * 60_000;
	const lastWords = async () =>
		((await view.textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").slice(-600);
	// Sped up: if Claude has already finished, nothing comes and the wait is dead air.
	await d.fast(() => stop.waitFor({ timeout: 30_000 }).catch(() => {}));
	for (;;) {
		const state = await d.fast(async () => {
			for (;;) {
				if (Date.now() > until)
					throw new Error(
						`${what}: Claude was still working after ${minutes} minutes: ${await lastWords()}`,
					);
				if (await question.count()) return "question";
				if (await card.isVisible()) return "card";
				if (!(await stop.isVisible())) {
					// Settled: no stop button for two seconds.
					await p.waitForTimeout(2000);
					if (!(await stop.isVisible()) && !(await card.isVisible())) return "stopped";
				}
				await p.waitForTimeout(400);
			}
		});
		if (state === "question") {
			const asked = question.first();
			const text = ((await asked.textContent()) ?? "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 200);
			if (!answer)
				throw new Error(`${what}: Claude asked a question instead of working: ${text}`);
			d.cardSeen(`question, answered "${answer}": ${text}`);
			await d.wait(1500);
			await d.click(asked.getByText(answer, { exact: true }));
			await d.wait(600);
			await d.click(asked.getByRole("button", { name: /^Submit/ }));
			await asked.waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
			await d.wait(800);
			continue;
		}
		if (state === "stopped") break;
		const plan = card.getByRole("button", { name: "Yes, and accept edits" });
		const isPlan = (await plan.count()) > 0;
		const text = ((await card.textContent()) ?? "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 200);
		d.cardSeen(isPlan ? `plan approval: ${text}` : text);
		const keep = onCard ? await onCard({ plan: isPlan, text }) : false;
		await d.wait(1500);
		await d.point(card, 700);
		await d.wait(2000);
		if (keep) await d.untilQuiet();
		await d.click(
			isPlan ? plan : card.getByRole("button", { name: "Allow once" }),
			450,
		);
		await card.waitFor({ state: "detached", timeout: 15_000 }).catch(() => {});
		await d.wait(300);
	}
	if (!(await done()))
		throw new Error(
			`${what}: Claude finished but the result is not there: ${await lastWords()}`,
		);
}

// Types a message into the chat and sends it.
export async function ask(d: Director, text: string) {
	const input = chat(d.page).getByTestId("chat-composer-input");
	await d.click(input);
	await d.keys(text, 28);
	await d.wait(600);
	await d.click(chat(d.page).getByTestId("chat-composer-send"));
}

// The file names in the chat's last files-changed list.
export const changedFiles = async (p: Page) =>
	(
		await chat(p)
			.getByTestId("chat-files-changed")
			.last()
			.getByTestId("chat-changed-file")
			.allTextContents()
	).join("\n");

// The site's theme switch in the header's menu bar.
export const themeSwitch = (p: Page) =>
	previewFrame(p)
		.locator("header")
		.getByRole("button", { name: /theme|dark|light|mode/i })
		.first();
// Something on the page that tells light from dark: the root's attributes and the body's colour.
export const pageLook = (p: Page) =>
	previewFrame(p)
		.locator("html")
		.evaluate(
			(html) =>
				`${html.outerHTML.slice(0, html.outerHTML.indexOf(">"))} ${getComputedStyle(document.body).backgroundColor}`,
		);

// Closes a finished tab with its close button, so later tab names are never cut short.
export async function closeTab(d: Director, tab: Locator) {
	const id = await tab.getAttribute("data-testid");
	const close = id ? d.page.getByTestId(`${id}-close`) : undefined;
	if (close && (await close.count())) {
		await d.click(close, 400);
	} else {
		await d.click(tab, 400);
		await d.press("Delete");
	}
	await tab.waitFor({ state: "detached", timeout: 10_000 });
	await d.wait(300);
}
