// Scenes 1 to 8 of the walk-through video (e2e/demo/STORYBOARD.md): the
// workspace, a terminal, the clone, files, checks and meeting Claude Code.
import type { Page } from "@playwright/test";
import type { Director } from "./director";
import { asStudent, portfolioUrl, startWarmTurn, take, warmSocket } from "./take";
import {
	chat,
	closeTab,
	editor,
	fileTree,
	openFile,
	previewFrame,
	projectsNav,
	rightTab,
	run,
	runToPrompt,
	statusBar,
	terminalRows,
	termShows,
	treeItem,
	workTab,
	zoomOut,
} from "./workspace-ui";

export type Scene = { id: string; run: (d: Director) => Promise<void> };

// The name the student gives the cloned project in scene 3, which every
// later scene's project menu shows.
const projectName = "Riley Chen: portfolio";

// The checks scene 7 sets up, in order: name and command.
const checks = [
	["Tests", "npm test"],
	["Lint", "npm run lint"],
	["Build", "npm run build"],
	["Dev server", "npm run dev"],
];

// The chat tab scene 8 opens, found by its id from then on.
// Set in scene 8.
let chatTabDomId = "";
export const chatTab = (p: Page) => p.locator(`[role=tab][id="${chatTabDomId}"]`);
export const chatTabId = () => chatTabDomId;

// How far scene 2 dragged the side panes' dividers, so scene 3 can put them back.
const sideDrags = { projects: 0, files: 0 };

// The warm-up turn, started in scene 1 and checked in scene 8.
let warm: Promise<string> | undefined;

// A pause long enough for a share of beat n, or `least` ms when checking.
export const share = (d: Director, n: number, parts: number, least: number) =>
	Math.max(least, (d.beatLength(n) * 1000) / parts);

// Starts the checks together, as a student would, and waits for all to pass.
export async function runChecks(d: Director, ids: string[]) {
	const p = d.page;
	for (const id of ids) {
		if (!(await p.getByTestId(`check-run-${id}`).count()))
			throw new Error(`no ${id} check`);
		await d.click(p.getByTestId(`check-run-${id}`), 400);
		await d.wait(150);
	}
	// Long enough for each to start, so an earlier run's result is not taken for this one.
	await d.wait(700);
	await d.fast(async () => {
		for (const id of ids) {
			await p.getByTestId(`check-run-${id}`).waitFor({ timeout: 180_000 });
			await p
				.getByTestId(`check-state-${id}`)
				.getByText("Passed")
				.waitFor({ timeout: 180_000 });
		}
	});
}

export const tourScenes: Scene[] = [
	{
		id: "s01",
		run: async (d) => {
			const p = d.page;
			// The page opened on the starting screen before the clock started; the
			// narrator talks over the start, sped up if it is slow.
			await d.say(1);
			await d.wait(2500);
			const ready = p.getByTestId("work-tabs");
			if (!(await ready.isVisible()))
				await d.fast(() => ready.waitFor({ timeout: 180_000 }));
			warm = startWarmTurn();
			await d.wait(1500);
			await d.say(2);
			const areas = [
				projectsNav(p),
				p.getByRole("main", { name: "Work area" }),
				p.getByRole("tablist", { name: /^Files, checks/ }),
				statusBar(p),
			];
			for (const area of areas) {
				await d.point(area, 900);
				await d.wait(share(d, 2, areas.length, 1800) - 900);
			}
		},
	},
	{
		id: "s02",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(p.getByRole("button", { name: "Open a terminal" }));
			await termShows(p, /student@riley:~.*\$/, 20_000);
			await zoomOut(d, 3);
			await d.click(p.locator(".pk-termgroup:not([hidden]) .xterm-screen").first());
			await run(d, "fastfetch");
			await termShows(p, /OS: /, 15_000);
			await d.linger(700);
			// Narrow both side panes, so fastfetch and btop each have room beside the other.
			sideDrags.projects = await d.drag(
				p.getByRole("separator", { name: "Resize project list" }),
				-200,
				350,
			);
			await d.wait(100);
			sideDrags.files = await d.drag(
				p.getByRole("separator", { name: "Resize file tree" }),
				300,
				350,
			);
			await d.wait(150);
			await d.say(2);
			await d.click(p.getByRole("button", { name: /^Actions for Terminal/ }).first());
			await d.wait(500);
			// The keyboard opens the submenu: a mouse path to it would cross Split down.
			const splitRight = p.getByRole("menuitem", { name: "Split right" });
			await d.point(splitRight, 650, false);
			await splitRight.focus();
			await d.press("ArrowRight");
			const terminal = p
				.getByRole("menu", { name: "Split right" })
				.getByRole("menuitem", { name: "Terminal" });
			await d.point(terminal, 500, false);
			await d.wait(300);
			await terminal.focus();
			await d.press("Enter");
			await d.wait(1500);
			await termShows(p, /student@riley:~.*\$/, 20_000);
			await zoomOut(d, 3);
			await d.click(p.locator(".pk-termgroup:not([hidden]) .xterm-screen").last());
			await run(d, "btop");
			await d.wait(1500);
			// The split pane is narrower than btop's 80 columns: zoom it out until btop draws.
			for (
				let i = 0;
				((await terminalRows(p).last().textContent()) ?? "").includes("too small");
				i++
			) {
				if (i === 8) throw new Error("btop still has no room after zooming out");
				await zoomOut(d, 1);
			}
			await d.wait(600);
			await d.say(3);
			// The tip about Alt+Shift+Q comes in the second half of the beat.
			await d.wait(share(d, 3, 2, 2500));
			await d.press("Alt+Shift+Q");
			await d.wait(2000);
			await d.click(rightTab(p, "Files"));
			await d.wait(1000);
		},
	},
	{
		id: "s03",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(p.getByRole("button", { name: "New project" }));
			await d.wait(500);
			await d.click(p.getByRole("menuitem", { name: "Clone repository…" }));
			const dialog = p.getByRole("dialog", { name: "Clone repository" });
			await d.wait(600);
			await d.click(dialog.getByRole("textbox", { name: "Repository URL" }));
			// Pasted, as a student would, so no typing sound.
			await dialog
				.getByRole("textbox", { name: "Repository URL" })
				.fill(`${portfolioUrl}.git`);
			await d.wait(1200);
			// The suggested name is replaced by the one every later scene shows,
			// as the narrator says so.
			const name = dialog.getByRole("textbox", { name: "Project name" });
			await d.point(name);
			await d.say(2);
			await d.click(name, 300);
			await p.keyboard.press("ControlOrMeta+A");
			await d.wait(400);
			await d.keys(projectName, 60);
			if ((await name.inputValue()) !== projectName) await name.fill(projectName);
			await d.wait(1200);
			await d.click(dialog.getByTestId("dialog-confirm"));
			await d.fast(async () => {
				await treeItem(p, "package.json").waitFor({ timeout: 120_000 });
				await d.wait(500);
			});
			// The side panes back to their width, now the terminals of scene 2 are out of view.
			await d.drag(
				p.getByRole("separator", { name: "Resize file tree" }),
				-sideDrags.files,
				500,
			);
			await d.drag(
				p.getByRole("separator", { name: "Resize project list" }),
				-sideDrags.projects,
				500,
			);
			await d.wait(800);
			await d.say(3);
			await d.point(fileTree(p), 800);
			await d.wait(share(d, 3, 2, 1500));
			await d.point(statusBar(p).getByText(/^main/), 800);
			await d.wait(2000);
		},
	},
	{
		id: "s04",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(p.getByTestId("launcher"));
			await d.wait(500);
			await d.click(
				p
					.getByRole("menu", { name: "New tab" })
					.getByRole("menuitem", { name: "Terminal" }),
			);
			const folder = take.portfolioDir.split("/").pop() ?? "";
			await termShows(p, new RegExp(`${folder}\\$`), 20_000);
			await d.wait(1500);
			await d.say(2);
			await runToPrompt(d, "sudo apt install -y tree");
			await d.wait(1000);
			await runToPrompt(d, "tree -L 2 -I node_modules");
			await d.linger(3000);
			await d.say(3);
			await runToPrompt(d, "npm install");
			await d.linger(2000);
		},
	},
	{
		id: "s05",
		run: async (d) => {
			const p = d.page;
			// The folders open as the narrator names them, so the file the
			// second beat names opens with one click.
			await d.say(1);
			await d.click(treeItem(p, "src"));
			await d.wait(400);
			await d.click(treeItem(p, "data"));
			await d.wait(600);
			await openFile(d, "README.md");
			await p.getByTestId("markdown-preview").first().waitFor();
			// The preview stays on screen until the narrator has finished with it.
			await d.hold();
			// The beat names resume.ts, so it starts once the file is on screen.
			await openFile(d, "src/data/resume.ts");
			const job = editor(p)
				.locator(".view-line", { hasText: "export interface Job" })
				.getByText("Job", { exact: true });
			await job.waitFor();
			await d.say(2);
			await d.wait(800);
			await d.point(job, 800);
			await d.fast(() =>
				p.locator(".monaco-hover:not(.hidden)").first().waitFor({ timeout: 90_000 }),
			);
			await d.wait(2000);
			await d.say(3);
			await d.click(p.getByRole("button", { name: "Find in files" }));
			await d.type(p.getByTestId("search-input"), "Projects");
			await d.press("Enter");
			await d.linger(3500);
			await d.click(p.getByRole("button", { name: "Close search" }), 350);
			await d.wait(150);
		},
	},
	{
		id: "s06",
		run: async (d) => {
			const p = d.page;
			await openFile(d, "src/main.ts", 400);
			// Code help marks an unused import as a warning, not an error.
			const underline = editor(p).locator(".squiggly-warning").first();
			await d.fast(() => underline.waitFor({ timeout: 90_000 }));
			await d.say(1);
			await d.point(underline, 800);
			await d.wait(share(d, 1, 2, 2500));
			await d.click(rightTab(p, "Problems"));
			await d.wait(1000);
			const problem = p.getByRole("button", { name: /formatRange/ });
			await d.click(problem);
			await d.wait(1000);
			await d.say(2);
			await d.wait(share(d, 2, 2, 800));
			// The cursor is on the unused import: select the whole line and delete it.
			await p.keyboard.press("Home");
			await p.keyboard.press("Shift+ArrowDown");
			await d.wait(500);
			await d.press("Backspace");
			await problem.waitFor({ state: "detached", timeout: 60_000 });
			await d.wait(1000);
			// Finished with, so later tab names have room; main.ts last, once it has saved.
			await closeTab(d, workTab(p, "README.md"));
			await closeTab(d, workTab(p, "resume.ts"));
			await d.wait(800);
			await closeTab(d, workTab(p, "main.ts"));
		},
	},
	{
		id: "s07",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(rightTab(p, "Checks"));
			await d.wait(800);
			await d.click(p.getByTestId("checks-empty-edit"));
			const dialog = p.getByTestId("dialog-edit-checks");
			await dialog.waitFor();
			await d.wait(300);
			// A quick hand, so the dev server is typed as the narrator names it.
			for (const [i, [name, command]] of checks.entries()) {
				if (i > 0) await d.click(dialog.getByTestId("check-add"), 350);
				for (const [field, text] of [
					[dialog.getByTestId(`check-name-${i}`), name],
					[dialog.getByTestId(`check-command-${i}`), command],
				] as const) {
					await field.fill("");
					await d.type(field, text, 40, 350);
					if ((await field.inputValue()) !== text) await field.fill(text);
				}
				await d.wait(200);
			}
			await d.wait(400);
			await d.click(dialog.getByTestId("dialog-confirm"), 400);
			await dialog.waitFor({ state: "detached" });
			// The beat names the file, so it starts once checks.json is on screen.
			await d.click(rightTab(p, "Files"));
			const folder = treeItem(p, ".portikus");
			if ((await folder.getAttribute("aria-expanded")) !== "true")
				await d.click(folder);
			await treeItem(p, "checks.json").waitFor();
			await d.wait(300);
			await d.say(2);
			await d.point(treeItem(p, "checks.json"), 700);
			await d.say(3);
			await d.click(rightTab(p, "Checks"));
			await d.wait(500);
			await runChecks(d, ["tests", "lint", "build"]);
			await d.say(4);
			await d.point(p.getByTestId("check-state-build"), 600);
			await d.say(5);
			await d.click(p.getByTestId("check-run-dev-server"));
			await d.fast(() =>
				p
					.getByTestId("check-output-dev-server")
					.getByText(/localhost:5173/)
					.waitFor({ timeout: 60_000 }),
			);
			await d.wait(share(d, 5, 4, 2500));
			await d.click(rightTab(p, "Running"));
			const port = p.getByRole("button", { name: "Preview port 5173" });
			await d.fast(() => port.waitFor({ timeout: 60_000 }));
			await d.wait(share(d, 5, 4, 1500));
			await d.click(port);
			await d.fast(() =>
				previewFrame(p).getByText("Riley Chen").first().waitFor({ timeout: 60_000 }),
			);
			await d.wait(3000);
		},
	},
	{
		id: "s08",
		run: async (d) => {
			const p = d.page;
			// The warm-up turn from scene 1 must have started for the figure to come.
			await warm;
			const plan = statusBar(p).getByText(/^Claude/);
			await d.fast(() => plan.waitFor({ timeout: 120_000 }));
			// The narration names the terminal and the chat first, then the plan figure.
			await d.say(1);
			asStudent(`tmux -L ${warmSocket} kill-server`).catch(() => "");
			await d.click(p.getByTestId("launcher"));
			await d.wait(2500);
			await d.click(
				p
					.getByRole("menu", { name: "New tab" })
					.getByRole("menuitem", { name: "Claude Code (GUI)" }),
			);
			const view = chat(p);
			await view
				.getByTestId("composer-model")
				.waitFor({ state: "attached", timeout: 60_000 });
			// Its title becomes the conversation's after the first turn, so keep its id.
			chatTabDomId =
				(await p
					.getByRole("tablist", { name: /^Open tabs in / })
					.getByRole("tab", { selected: true })
					.getAttribute("id")) ?? "";
			if (!chatTabDomId) throw new Error("the new chat tab has no id");
			await d.wait(1500);
			await d.point(plan, 800);
			const options = view.getByTestId("composer-options");
			await d.untilQuiet();
			if ((await options.getAttribute("aria-expanded")) !== "true")
				await d.click(options);
			await view.getByTestId("composer-picks").waitFor();
			await d.say(2);
			await d.point(view.getByTestId("composer-model"));
			await d.wait(share(d, 2, 2, 1500));
			await d.point(view.getByTestId("composer-effort"));
			// The menu opens before the modes' beats; each mode is pointed at, and
			// its beat starts, once the beat before has finished.
			await d.untilQuiet();
			await d.click(view.getByTestId("composer-mode"));
			const modes = p.getByRole("menu", { name: /^Permissions / });
			for (const [i, mode] of [
				"Ask",
				"Accept edits",
				"Plan",
				"Auto",
				"Bypass permissions",
			].entries()) {
				if (i > 0) await d.untilQuiet();
				await d.point(
					modes.getByRole("menuitemradio", { name: mode, exact: true }),
					500,
				);
				await d.wait(200);
				await d.say(3 + i);
			}
			await d.untilQuiet();
			await p.keyboard.press("Escape");
		},
	},
];
