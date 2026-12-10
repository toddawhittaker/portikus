// Scenes 9 to 20 of the walk-through video (e2e/demo/STORYBOARD.md): work
// with Claude Code, Docker, checks again, the commit, and the workspace's
// safety nets.
import type { Locator, Page } from "@playwright/test";
import type { Director } from "./director";
import { chatTab, chatTabId, runChecks, type Scene, share } from "./scenes-tour";
import { githubMoved } from "./take";
import {
	ask,
	changedFiles,
	chat,
	claudeTurn,
	closeTab,
	fileTree,
	openFile,
	pageLook,
	previewFrame,
	projectsNav,
	rightTab,
	runToPrompt,
	terminalRows,
	themeSwitch,
	workTab,
} from "./workspace-ui";

// The prompts, word for word from the storyboard. A chained command is not
// covered by the allow rules, so prompts that run commands ask for one at a time.
const oneAtATime = " Run each command on its own; don't chain commands.";
const darkModePrompt =
	"Add a light/dark mode switch to the site header. It should remember the choice. " +
	"Keep it small: colour settings in style.css and one button. To check it, run npm test and nothing else." +
	oneAtATime;
const internshipPrompt =
	"Add my summer internship: Software Engineering Intern at Initech in Austin, Texas, May to August 2026. " +
	"I fixed Y2K38 bugs, moving 32-bit timestamps to 64-bit in the billing system, and wrote tests that set the clock to 2038. " +
	"Just update the data file; don't run anything.";
const dockerPrompt =
	"Write a Dockerfile that builds the site with node:24-alpine and serves it with nginx:alpine, and a .dockerignore. " +
	"Then build the image as portfolio and run it on port 8080. Don't add checks." +
	oneAtATime;
const readmeRest =
	" matches what the site does now, including the dark mode switch and the Docker image, and update it if not. Don't run anything.";
const commitPrompt =
	"Commit these changes with a clear message, then push to GitHub as a separate command. " +
	"The checks already passed; don't run them again." +
	oneAtATime;

// The changed project files in the order their diffs are worth trying:
// with removed lines first, fewest changes first so they fit on one screen;
// then main.ts, whose diff against the last commit also shows the import
// deleted in scene 6; then the rest, most added lines first. Claude's own
// plan file is outside the project and has no button, so it never shows.
async function diffCandidates(changed: Locator): Promise<Locator[]> {
	const rows = await changed
		.getByTestId("chat-changed-file")
		.filter({ has: changed.page().getByRole("button") })
		.all();
	const ranked: { open: Locator; rank: number }[] = [];
	for (const row of rows) {
		const text = (await row.textContent()) ?? "";
		const added = Number(/\+(\d+)/.exec(text)?.[1] ?? 0);
		const removed = Number(/\u2212(\d+)/.exec(text)?.[1] ?? 0);
		const rank =
			removed > 0
				? added + removed
				: /\bmain\.ts\b/.test(text)
					? 100_000
					: 200_000 - added;
		ranked.push({ open: row.getByRole("button"), rank });
	}
	if (!ranked.length)
		throw new Error("no changed file in the project to show a diff of");
	return ranked.sort((a, b) => a.rank - b.rank).map((r) => r.open);
}

// Whether the diff on screen shows a removed and an added line. A diff that
// fails to load once (it is not retried on its own) is read again by
// switching the tab to Edit and back to Diff, as a student would.
async function showsRedAndGreen(d: Director, diff: Locator): Promise<boolean> {
	const p = d.page;
	const red = diff.locator(".line-delete, .char-delete").first();
	const green = diff.locator(".line-insert, .char-insert").first();
	const failed = p.getByTestId("diff-failed").filter({ visible: true }).first();
	const toggle = (name: string) =>
		p.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
	for (let attempt = 0; attempt < 3; attempt++) {
		const outcome = await d.fast(() =>
			Promise.any([
				red.waitFor({ timeout: 10_000 }).then(() => "red"),
				failed.waitFor({ timeout: 10_000 }).then(() => "failed"),
			]).catch(() => "nothing"),
		);
		if (outcome === "red")
			return green.waitFor({ timeout: 3_000 }).then(
				() => true,
				() => false,
			);
		if (outcome !== "failed") return false;
		console.log("demo: the diff failed to load; reading it again");
		await d.click(toggle("Edit"), 500);
		await d.wait(600);
		await d.click(toggle("Diff"), 400);
	}
	return false;
}

// The agent row under the project, which shows working, finished or needs input.
const agentRow = (p: Page) =>
	projectsNav(p).locator("[data-testid^='agent-row-']").first();

export const claudeScenes: Scene[] = [
	{
		id: "s09",
		run: async (d) => {
			const p = d.page;
			const view = chat(p);
			await d.say(1);
			await d.click(view.getByTestId("composer-mode"));
			await d.wait(500);
			await d.click(
				p
					.getByRole("menu", { name: /^Permissions / })
					.getByRole("menuitemradio", { name: "Plan", exact: true }),
			);
			await d.wait(400);
			await ask(d, darkModePrompt);
			let asked = 0;
			await claudeTurn(
				d,
				"the dark mode switch",
				async () => (await changedFiles(p)).length > 0,
				async (card) => {
					if (card.plan && asked === 0) {
						await d.say(++asked + 1);
						return false;
					}
					if (
						/\bnpm(\s+--prefix\s+\S+)?\s+test(?![a-z:-])/.test(card.text) &&
						asked === 1
					) {
						await d.say(++asked + 1);
						// The beat is about this card: it stays up until the beat ends.
						return true;
					}
					return false;
				},
			);
			if (asked < 2)
				throw new Error(
					`the dark mode switch: Claude showed ${asked} of the plan and npm test cards`,
				);
			await d.say(4);
			await d.point(view.getByTestId("chat-files-changed").last(), 700);
			await d.linger(2500);
		},
	},
	{
		id: "s10",
		run: async (d) => {
			const p = d.page;
			// The list starts folded: open it, then the diff of a project file
			// with removed and added lines, never Claude's own plan file.
			const changed = chat(p).getByTestId("chat-files-changed").last();
			if (!(await changed.evaluate((e) => (e as HTMLDetailsElement).open)))
				await d.click(changed.locator("summary"));
			await d.wait(600);
			await d.say(1);
			// Each candidate's diff is opened until one shows red and green lines.
			const diff = p.locator(".monaco-diff-editor").filter({ visible: true }).first();
			const selected = p
				.getByRole("tablist", { name: /^Open tabs in / })
				.getByRole("tab", { selected: true });
			let diffTab: Locator | undefined;
			let redAndGreen = false;
			for (const open of await diffCandidates(changed)) {
				const name = (await open.textContent()) ?? "";
				if (diffTab) {
					await closeTab(d, diffTab);
					await d.click(chatTab(p), 400);
				}
				await d.click(open, 600);
				// The diff may open in a tab of its own; if so, it is closed afterwards.
				const diffId = (await selected.getAttribute("id")) ?? "";
				diffTab =
					diffId === chatTabId() ? undefined : p.locator(`[role=tab][id="${diffId}"]`);
				redAndGreen = await showsRedAndGreen(d, diff);
				if (redAndGreen) break;
				console.log(`demo: ${name} shows no red and green lines`);
			}
			if (!redAndGreen)
				console.log(
					"demo: no diff shows removed and added lines, but the narration names both",
				);
			// The colours are named only once both are on screen.
			await d.say(2);
			await d
				.point(diff.locator(".line-delete, .char-delete").first(), 600, false)
				.catch(() => {});
			await d.wait(4000);
			await d.click(rightTab(p, "Files"));
			await d.wait(500);
			const modified = fileTree(p).getByText("M", { exact: true }).first();
			await d.point(modified, 700);
			await d.linger(2500);
			await d.click(workTab(p, /^Preview 5173/));
			await d.wait(500);
			await d.say(3);
			const before = await pageLook(p);
			await d.click(themeSwitch(p));
			await d.wait(1500);
			if ((await pageLook(p)) === before)
				throw new Error("the new switch did not change the page");
			await d.click(themeSwitch(p));
			await d.wait(1500);
			// The diff tab is finished with.
			if (diffTab) await closeTab(d, diffTab);
		},
	},
	{
		id: "s11",
		run: async (d) => {
			const p = d.page;
			// Scroll to Experience first; in pick mode the page takes no scrolling.
			const heading = previewFrame(p)
				.getByRole("heading", { name: /^experience$/i })
				.first();
			await heading.scrollIntoViewIfNeeded();
			await d.wait(300);
			await d.say(1);
			await d.click(p.getByRole("button", { name: "Pick an element" }));
			await d.wait(1000);
			await d.say(2);
			// The pointer outlines the heading; Up moves to its section, as the pick layer says.
			await d.point(heading, 800);
			await d.wait(1200);
			const layer = p
				.locator('iframe[title^="Preview of port"]')
				.filter({ visible: true })
				.first()
				.contentFrame()
				.getByRole("application", { name: /^Pick mode/ });
			await layer.focus();
			const status = p.getByTestId("preview-status");
			for (let i = 0; !/^section/.test((await status.textContent()) ?? ""); i++) {
				if (i === 3)
					throw new Error(
						`the pick never reached the Experience section: ${await status.textContent()}`,
					);
				await d.press("ArrowUp");
				await d.wait(900);
			}
			await d.wait(800);
			await d.press("Enter");
			await chatTab(p)
				.and(p.locator("[aria-selected=true]"))
				.waitFor({ timeout: 15_000 });
			await chat(p).getByTestId("composer-chip").first().waitFor();
			await d.wait(1000);
			await ask(d, internshipPrompt);
			await claudeTurn(d, "the internship", async () =>
				(await changedFiles(p)).includes("resume.ts"),
			);
			await d.click(workTab(p, /^Preview 5173/), 450);
			const firstJob = previewFrame(p)
				.getByText(/Software Engineering Intern/)
				.first();
			await d.fast(() => firstJob.waitFor({ timeout: 30_000 }));
			// The new entry lands at the foot of the frame: an eased scroll,
			// the pointer resting over the page, brings it to the middle.
			await d.point(firstJob, 400, false);
			await firstJob.evaluate((title) =>
				(title.closest("li, article") ?? title).scrollIntoView({
					behavior: "smooth",
					block: "center",
				}),
			);
			await d.wait(900);
			await d.say(3);
			await d.point(firstJob, 700, false);
		},
	},
	{
		id: "s12",
		run: async (d) => {
			const p = d.page;
			const cardsBefore = d.cards.length;
			await d.click(chatTab(p));
			await d.wait(400);
			await d.say(1);
			const view = chat(p);
			await d.click(view.getByTestId("chat-composer-input"));
			await d.keys(dockerPrompt, 28);
			await d.wait(600);
			// Sent with Enter and the chat left at once: a stop or a question
			// Claude raises while its tab is in view counts as seen and pops up
			// nothing (SPEC.md 8.5, 10.8), so it must happen out of sight.
			const preview = workTab(p, /^Preview 5173/);
			await d.point(preview, 650, false);
			const row = agentRow(p);
			await p.keyboard.press("Enter");
			await preview.click();
			await d.ripple();
			// The row may still show the last turn's "Finished" for a moment;
			// only a question already waiting means the pop-up is lost.
			const early = (await row.textContent()) ?? "";
			if (/needs input/i.test(early))
				throw new Error(
					`the Docker image: Claude stopped before the chat was out of sight, so no pop-up will come: ${early}`,
				);
			await row.getByText(/working/i).waitFor({ timeout: 30_000 });
			await d.say(2);
			await d.point(row, 800);
			await d.wait(share(d, 2, 2, 2500));
			await d.click(
				previewFrame(p).getByRole("link", { name: "Videos", exact: true }).first(),
			);
			await d.wait(1500);
			// Claude works on in real time while the narrator finishes; the
			// picture waits on the Videos page.
			await d.hold();
			const popup = p
				.getByRole("region", { name: /^Notifications/ })
				.getByRole("listitem")
				.first();
			const popped = await d.fast(async () => {
				const until = Date.now() + 8 * 60_000;
				while (/working/i.test((await row.textContent()) ?? "")) {
					if (Date.now() > until)
						throw new Error(
							"the Docker image: Claude was still working after 8 minutes",
						);
					await p.waitForTimeout(500);
				}
				return popup.waitFor({ timeout: 15_000 }).then(
					() => true,
					() => false,
				);
			});
			if (!popped)
				console.log(
					`demo: no pop-up when Claude stopped; the row says ${(await row.textContent())?.replace(/\s+/g, " ")}`,
				);
			await d.say(3);
			await d.wait(share(d, 3, 2, 1500));
			await d.press("F8");
			await d.wait(900);
			if (await popup.isVisible()) {
				await d.point(popup, 500, false);
				await d.wait(900);
			}
			await d.click(chatTab(p), 450);
			await d.wait(200);
			// Claude has stopped; only a card or a question left waiting needs the turn helper.
			const dockerDone = async () => (await changedFiles(p)).includes("Dockerfile");
			const waiting = chat(p)
				.locator("[data-testid=chat-permission-card], [data-testid=chat-question-card]")
				.filter({ visible: true });
			if (await waiting.count()) await claudeTurn(d, "the Docker image", dockerDone);
			else if (!(await dockerDone()))
				throw new Error(
					"the Docker image: Claude stopped without writing a Dockerfile",
				);
			if (d.cards.length > cardsBefore)
				console.log("demo: Claude stopped for a permission card in the Docker turn");
			await d.click(rightTab(p, "Files"), 400);
			await openFile(d, "Dockerfile", 450);
			await d.say(4);
			// The beat ends on the port, so Running comes in for its last sentence.
			await d.wait(Math.max(d.beatLength(4) * 1000 - 3500, 3000));
			await closeTab(d, workTab(p, "Dockerfile"));
			await d.click(rightTab(p, "Running"));
			const container = p.getByTestId("running-row-8080");
			await d.fast(() => container.getByText("Docker").waitFor({ timeout: 60_000 }));
			await d.say(5);
			await d.point(container.getByText("Docker"), 700);
			await d.wait(share(d, 5, 3, 2000));
			await d.click(p.getByRole("button", { name: "Preview port 8080" }));
			await d.fast(() =>
				previewFrame(p).getByText("Riley Chen").first().waitFor({ timeout: 60_000 }),
			);
		},
	},
	{
		id: "s13",
		run: async (d) => {
			const p = d.page;
			await d.click(chatTab(p));
			const view = chat(p);
			await d.say(1);
			await d.click(view.getByTestId("chat-composer-input"));
			await d.keys("Check ", 60);
			await d.keys("@", 60);
			const files = view.getByRole("listbox", { name: "Files" });
			await files.waitFor();
			await d.wait(600);
			await d.keys("READ", 90);
			const readme = files.getByRole("option", { name: "README.md", exact: true });
			await d.point(readme, 500, false);
			await d.wait(600);
			await d.press("Enter");
			await d.say(2);
			await d.keys(readmeRest, 28);
			await d.wait(600);
			await d.click(view.getByTestId("chat-composer-send"));
			await claudeTurn(d, "the README", async () =>
				(await changedFiles(p)).includes("README.md"),
			);
			await d.click(rightTab(p, "Files"));
			await openFile(d, "README.md");
			const docker = p
				.getByTestId("markdown-preview")
				.filter({ visible: true })
				.getByText(/Docker/)
				.first();
			await docker.waitFor();
			await docker.scrollIntoViewIfNeeded();
			await d.say(3);
			await d.point(docker, 700);
			// The README stays up for most of its beat; the slash menu opens as it ends.
			await d.wait(Math.max(d.beatLength(3) * 1000 - 3000, 1500));
			await closeTab(d, workTab(p, "README.md"));
			await d.click(chatTab(p), 400);
			await d.click(view.getByTestId("chat-composer-input"), 400);
			await d.keys("/", 60);
			await view.getByRole("listbox", { name: "Commands" }).waitFor();
			await d.say(4);
			await d.wait(2800);
			await d.press("Escape");
			await d.press("Backspace");
			await d.wait(400);
			await d.keys("! git status", 70);
			await d.wait(400);
			await d.press("Enter");
			const shell = view.getByTestId("chat-shell-output").last();
			await d.fast(() =>
				shell
					.getByText(/On branch/)
					.first()
					.waitFor({ timeout: 120_000 }),
			);
			await d.point(shell, 700);
		},
	},
	{
		id: "s14",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(rightTab(p, "Checks"));
			await d.wait(500);
			await runChecks(d, ["tests", "lint", "build"]);
			await d.say(2);
			await d.point(p.getByTestId("check-state-dev-server"), 700);
		},
	},
	{
		id: "s15",
		run: async (d) => {
			const p = d.page;
			await d.click(chatTab(p));
			const view = chat(p);
			const options = view.getByTestId("composer-options");
			if ((await options.getAttribute("aria-expanded")) !== "true")
				await d.click(options);
			await d.say(1);
			await d.point(view.getByTestId("composer-context").first(), 800);
			await d.say(2);
			const started = Date.now();
			await d.click(view.getByTestId("chat-composer-input"));
			await d.keys("/", 60);
			const commands = view.getByRole("listbox", { name: "Commands" });
			await commands.waitFor();
			// Each command is pointed at as its sentence starts, as fractions of the beat.
			const length = Math.max(d.beatLength(2) * 1000, 6000);
			for (const [name, at] of [
				["/compact", 0.1],
				["/handoff", 0.33],
				["/clear", 0.8],
			] as const) {
				const due = started + at * length - Date.now();
				if (due > 0) await d.wait(due);
				await d.point(
					commands.getByRole("option", { name: new RegExp(`^${name}\\b`) }),
					600,
					false,
				);
			}
			await d.say(3);
			await d.keys("clear", 90);
			await d.wait(500);
			// Enter takes /clear from the menu, and Enter again sends it.
			await d.press("Enter");
			await d.wait(700);
			const input = view.getByTestId("chat-composer-input");
			if (((await input.textContent()) ?? "").includes("/clear"))
				await d.press("Enter");
			await view
				.getByTestId("chat-files-changed")
				.first()
				.waitFor({ state: "detached", timeout: 30_000 });
			await d.wait(800);
			await d.point(view.getByTestId("composer-context").first(), 800);
			await d.linger(3000);
		},
	},
	{
		id: "s16",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await ask(d, commitPrompt);
			let said = false;
			// Beat 2 is about the commit card, whatever Claude asks first, and
			// ends on the push card, which stays up until the beat has finished.
			await claudeTurn(
				d,
				"the commit and push",
				githubMoved,
				async (card) => {
					if (!said && /\bgit (-C \S+ )?commit(?![a-z-])/.test(card.text)) {
						said = true;
						await d.say(2);
						return false;
					}
					return said && /\bgit (-C \S+ )?push(?![a-z-])/.test(card.text);
				},
				"Include it",
			);
			if (!said)
				throw new Error("the commit and push: Claude never asked before committing");
			await d.click(rightTab(p, "Files"), 400);
			// Claude may leave Portikus's own .portikus folder out of the commit.
			const cleared = p.getByRole("button", { name: /^Changes \(0\)/ });
			const changes = p.getByRole("button", { name: /^Changes \(\d+\)/ });
			const allClear = await d.fast(() =>
				cleared.waitFor({ timeout: 15_000 }).then(
					() => true,
					() => false,
				),
			);
			if (!allClear)
				console.log(
					`demo: after the commit Files still lists ${await changes.textContent()}`,
				);
			await d.say(3);
			await d.point(changes, 600);
			await d.wait(400);
			// The repository is private, so the terminal shows the commit on GitHub's main.
			await d.click(workTab(p, /^Terminal/), 400);
			await d.click(
				p.locator(".pk-termgroup:not([hidden]) .xterm-screen").first(),
				350,
			);
			await runToPrompt(d, "clear && git log --oneline --decorate -3");
			await d.say(4);
			await d.point(terminalRows(p).first(), 700, false);
		},
	},
	{
		id: "s17",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(rightTab(p, "Monitor"));
			// Node programs show by their thread name, MainThread; the dev server's
			// row is the clearest one to stop.
			const stop = p.getByRole("button", { name: /^Stop npm run dev / });
			await stop.waitFor({ timeout: 30_000 });
			await d.say(2);
			// Each point lands as its sentence starts, as fractions of the beat:
			// limits, the status bar, a runaway program, Stop, then Your workspace,
			// where Reset Docker lives.
			const length = Math.max(d.beatLength(2) * 1000, 10_000);
			const started = Date.now();
			const points: [Locator, number, boolean][] = [
				[p.getByRole("button", { name: /^Memory / }), 0, true],
				[p.getByRole("button", { name: /^Disk / }), 0.12, true],
				[p.getByRole("row").filter({ has: stop }), 0.27, true],
				[stop, 0.45, true],
				[p.getByTestId("workspace-status"), 0.75, false],
			];
			for (const [target, at, mouse] of points) {
				const due = started + at * length - Date.now();
				if (due > 0) await d.wait(due);
				await d.point(target, 650, mouse);
			}
		},
	},
	{
		id: "s18",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			// The menu opens as the narrator names it, about halfway through.
			await d.wait(Math.max(d.beatLength(1) * 500, 1000));
			await d.click(
				projectsNav(p).getByRole("button", { name: /^Actions for Riley Chen/ }),
			);
			await d.wait(500);
			await d.click(p.getByRole("menuitem", { name: "Recovery points…" }));
			const dialog = p.getByTestId("dialog-recovery-points");
			await dialog.getByTestId("recovery-list").waitFor();
			await d.wait(1500);
			const before = dialog
				.getByRole("row")
				.filter({ hasText: "Before Claude Code or Codex session" })
				.first();
			if (!(await before.count()))
				console.log(
					"demo: no recovery point made before the Claude session; showing the newest",
				);
			const session = (await before.count())
				? before
				: dialog.getByTestId("recovery-list").getByRole("row").nth(1);
			await d.point(session, 700);
			await d.say(2);
			await d.point(session.getByRole("button", { name: /^Restore to / }), 600);
			await d.wait(Math.max(share(d, 2, 1, 2500) - 2000, 1500));
			await d.click(dialog.getByRole("button", { name: "Close" }));
			await dialog.waitFor({ state: "detached" });
			await d.wait(800);
		},
	},
	{
		id: "s19",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(
				projectsNav(p).getByRole("button", { name: /^Actions for Riley Chen/ }),
			);
			await d.wait(500);
			await d.click(p.getByRole("menuitem", { name: "Share with my instructors…" }));
			const dialog = p.getByTestId("dialog-share-project");
			await dialog.waitFor();
			await d.wait(2500);
			await d.click(dialog.getByTestId("share-start"));
			await dialog.getByTestId("share-stop").waitFor();
			await d.wait(2000);
			await d.press("Escape");
			await dialog.waitFor({ state: "detached" });
			const tag = projectsNav(p).getByText("Shared", { exact: true });
			await tag.waitFor();
			await d.point(tag, 700);
			await d.linger(2500);
		},
	},
	{
		id: "s20",
		run: async (d) => {
			const p = d.page;
			await d.say(1);
			await d.click(p.getByTestId("workspace-status"));
			const dialog = p.getByTestId("dialog-workspace-status");
			await dialog.waitFor();
			await d.wait(1500);
			const keep = dialog.getByRole("region", { name: "Keep running" });
			await keep.scrollIntoViewIfNeeded();
			await d.point(keep, 700);
			await d.wait(1500);
			for (const choice of await keep.getByRole("button").all()) {
				await d.point(choice, 500);
				await d.wait(900);
			}
			// The dialog stays up until the narrator has finished with it.
			await d.hold();
			await d.press("Escape");
			await dialog.waitFor({ state: "detached" });
			await d.linger(1500);
		},
	},
];
